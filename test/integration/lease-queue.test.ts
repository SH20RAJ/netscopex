import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  getDbPool,
  closeDbPool,
  runMigrations,
  ProbeJobRepository,
  ProbeResultRepository,
  MonitorRepository,
} from "@netscopex/database";

describe("Durable Queue & Lease Lifecycle Integration", () => {
  const jobRepo = new ProbeJobRepository();
  const resultRepo = new ProbeResultRepository();
  const monitorRepo = new MonitorRepository();
  let monitorId: string;

  const makeProbeResult = (jobId: string, workerId: string) => ({
    jobId,
    monitorId,
    probeRegion: "us-east-local",
    workerId,
    statusCode: 200,
    success: true,
    timing: {
      dnsLookupMs: 1,
      tcpConnectionMs: 1,
      tlsHandshakeMs: 1,
      ttfbMs: 2,
      contentDownloadMs: 1,
      totalDurationMs: 6,
    },
    headers: {},
    executedAt: new Date(),
  });

  beforeAll(async () => {
    // Run schema migrations on test database
    await runMigrations();

    // Clean up any stale probe jobs from previous benchmark runs
    await getDbPool().query("DELETE FROM probe_jobs");

    // Create a monitor to associate probe jobs
    const orgRes = await getDbPool().query(`
      INSERT INTO organizations (name, slug)
      VALUES ('Queue Test Org', 'queue-org-${Date.now()}')
      RETURNING id;
    `);
    const orgId = orgRes.rows[0].id;

    const projRes = await getDbPool().query(`
      INSERT INTO projects (org_id, name, slug)
      VALUES ($1, 'Queue Test Project', 'queue-proj-${Date.now()}')
      RETURNING id;
    `, [orgId]);
    const projectId = projRes.rows[0].id;

    const monitor = await monitorRepo.create({
      projectId,
      name: "Queue Lease Monitor",
      url: "https://example.com/health",
    });
    monitorId = monitor.id;
  });

  afterAll(async () => {
    await closeDbPool();
  });

  it("enqueues a probe job with unique epoch and rejects duplicate enqueues idempotently", async () => {
    const scheduledTime = new Date();
    const jobId1 = await jobRepo.enqueue(monitorId, scheduledTime, {
      url: "https://example.com/health",
      method: "GET",
      headers: {},
      timeoutMs: 5000,
      expectedStatusCodes: [200],
      degradedLatencyThresholdMs: 2000,
    });

    expect(jobId1).not.toBeNull();

    // Attempt duplicate enqueue for identical scheduled epoch
    const jobId2 = await jobRepo.enqueue(monitorId, scheduledTime, {
      url: "https://example.com/health",
      method: "GET",
      headers: {},
      timeoutMs: 5000,
      expectedStatusCodes: [200],
      degradedLatencyThresholdMs: 2000,
    });

    // Idempotent rejection: duplicate job was not inserted
    expect(jobId2).toBeNull();
  });

  it("leases pending jobs to worker using FOR UPDATE SKIP LOCKED and completes them", async () => {
    const scheduledTime = new Date(Date.now() - 5000); // 5s in past (due)
    const jobId = await jobRepo.enqueue(monitorId, scheduledTime, {
      url: "https://example.com/health",
      method: "GET",
      headers: {},
      timeoutMs: 5000,
      expectedStatusCodes: [200],
      degradedLatencyThresholdMs: 2000,
      targetRegion: "us-east-local",
    });

    const leasedJobs = await jobRepo.pollAndLease("worker-node-1", "us-east-local", 5, 30000);
    const matched = leasedJobs.find((j) => j.id === jobId);
    expect(matched).toBeDefined();
    expect(matched?.targetRegion).toBe("us-east-local");

    // Completing the job
    const completed = await jobRepo.completeJob(jobId!, "worker-node-1", matched!.attempt);
    expect(completed).toBe(true);
  });

  it("recovers abandoned/stale leases automatically after worker timeout", async () => {
    // Insert an artificially expired leased job
    const expiredJobId = `job_expired_${Date.now()}`;
    await getDbPool().query(`
      INSERT INTO probe_jobs (
        id, monitor_id, scheduled_for, scheduled_epoch, status,
        lease_owner, lease_expires_at, target_region
      )
      VALUES (
        $1, $2, NOW() - INTERVAL '10 seconds', 99999999, 'LEASED',
        'crashed-worker-node', NOW() - INTERVAL '5 seconds', 'us-east-local'
      );
    `, [expiredJobId, monitorId]);

    // Run stale lease recovery sweep
    const recoveredCount = await jobRepo.recoverStaleLeases();
    expect(recoveredCount).toBeGreaterThanOrEqual(1);

    // Verify job is now PENDING and can be claimed by a healthy worker
    const checkRes = await getDbPool().query(
      "SELECT status, lease_owner, lease_expires_at FROM probe_jobs WHERE id = $1",
      [expiredJobId]
    );
    expect(checkRes.rows[0].status).toBe("PENDING");
    expect(checkRes.rows[0].lease_owner).toBeNull();

    // Reclaim the job with the same worker ID to model a still-running worker
    // polling again after its previous lease expired.
    const reclaimedJobs = await jobRepo.pollAndLease(
      "crashed-worker-node",
      "us-east-local",
      10,
      30000
    );
    const reclaimed = reclaimedJobs.find((job) => job.id === expiredJobId);
    expect(reclaimed?.attempt).toBe(1);

    // Worker ID alone is not sufficient: every mutation must carry the current
    // attempt token, and stale results must not be persisted.
    expect(await jobRepo.renewLease(expiredJobId, "crashed-worker-node", 0)).toBe(false);
    expect(await jobRepo.failJob(expiredJobId, "crashed-worker-node", 0)).toBe(false);
    expect(await jobRepo.completeJob(expiredJobId, "crashed-worker-node", 0)).toBe(false);
    const staleResult = await resultRepo.insertAndCompleteLease(
      makeProbeResult(expiredJobId, "crashed-worker-node"),
      { workerId: "crashed-worker-node", attempt: 0 }
    );
    expect(staleResult).toBeNull();

    expect(await jobRepo.renewLease(expiredJobId, "crashed-worker-node", reclaimed!.attempt)).toBe(true);
    const savedResult = await resultRepo.insertAndCompleteLease(
      makeProbeResult(expiredJobId, "crashed-worker-node"),
      { workerId: "crashed-worker-node", attempt: reclaimed!.attempt }
    );
    expect(savedResult?.workerId).toBe("crashed-worker-node");

    const completedRes = await getDbPool().query(
      "SELECT status FROM probe_jobs WHERE id = $1",
      [expiredJobId]
    );
    expect(completedRes.rows[0].status).toBe("COMPLETED");
  });

  it("marks expired leases as FAILED after the configured attempt budget is exhausted", async () => {
    const exhaustedJobId = `job_exhausted_${Date.now()}`;
    await getDbPool().query(
      `
      INSERT INTO probe_jobs (
        id, monitor_id, scheduled_for, scheduled_epoch, status,
        lease_owner, lease_expires_at, attempt, max_retries, target_region
      )
      VALUES (
        $1, $2, NOW() - INTERVAL '10 seconds', $3, 'LEASED',
        'crashed-worker-node', NOW() - INTERVAL '5 seconds', 3, 3, 'us-east-local'
      );
    `,
      [exhaustedJobId, monitorId, Date.now()]
    );

    await jobRepo.recoverStaleLeases();

    const failedRes = await getDbPool().query(
      "SELECT status, lease_owner, lease_expires_at FROM probe_jobs WHERE id = $1",
      [exhaustedJobId]
    );
    expect(failedRes.rows[0].status).toBe("FAILED");
    expect(failedRes.rows[0].lease_owner).toBeNull();
    expect(failedRes.rows[0].lease_expires_at).toBeNull();

    const polled = await jobRepo.pollAndLease(
      "healthy-worker-node",
      "us-east-local",
      20,
      30000
    );
    expect(polled.some((job) => job.id === exhaustedJobId)).toBe(false);
  });
});
