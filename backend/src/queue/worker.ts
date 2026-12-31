import { BookLiveAuth } from "../plugins/booklive/auth.js";
import { db, schema } from "../db/index.js";
import { eq } from "drizzle-orm";
import { jobQueue, type QueuedJob } from "./queue.js";
import { refreshBookLiveVolume } from "../plugins/booklive/index.js";
import { registry } from "../plugins/registry.js";
import type { DownloadJob, SessionData } from "../plugins/base.js";
import { getSettingValue } from "../api/routes/settings.js";
import { resolveOutputPath, zipAndCleanup, removeOldDownload } from "../storage/index.js";
import { notifyDownloadError, notifyQueueEmpty, resolvePendingReply } from "../discord/notify.js";
import { logger } from "../logger.js";
import path from "path";
import fs from "fs/promises";

const log = logger.child({ module: "Worker" });

const DEFAULT_POLL_INTERVAL = 5000; // 5 seconds

interface RunningJob {
  abortController: AbortController;
  outputDir: string;
  zipPath: string;
}

export class Worker {
  private running = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private runningJobs = new Map<number, RunningJob>();

  // Track completed/failed discord-sourced jobs since last queue-empty notification
  private discordCompleted: { title: string; volume: number; unit: string; filePath?: string }[] = [];
  private discordFailed: { title: string; volume: number; unit: string; error: string }[] = [];

  start(): void {
    if (this.running) return;
    this.running = true;
    log.info("Started");
    this.poll();
    this.timer = setInterval(() => this.poll(), DEFAULT_POLL_INTERVAL);
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    log.info("Stopped");
  }

  /**
   * Cancel a running job: abort the download, clean up partial files, update DB.
   */
  async cancelRunningJob(jobId: number): Promise<boolean> {
    const entry = this.runningJobs.get(jobId);
    if (!entry) return false;

    log.info(`Cancelling running job #${jobId}`);
    entry.abortController.abort();
    // The worker handles cleanup and the DB update when the job stops.
    return true;
  }

  private poll(): void {
    if (!this.running) return;

    try {
      this.dispatchReadyJobs();
    } catch (error) {
      log.error({ err: error }, "Queue poll failed, will retry on the next interval");
    }
  }

  private dispatchReadyJobs(): void {
    const parallel = getSettingValue<boolean>("download.parallelProviders") !== false;
    const limit = parallel ? (getSettingValue<number>("download.concurrency") ?? 0) : 1;
    const jobs = jobQueue.dequeueReady(limit);
    for (const job of jobs) {
      log.info(`Processing job #${job.id} (plugin: ${job.pluginId})`);
      void this.runJob(job).catch(error => log.error({ err: error }, `Failed to finalize job #${job.id}`));
    }

    if (jobs.length || this.runningJobs.size || jobQueue.hasActiveJobs()) return;
    if (this.discordCompleted.length + this.discordFailed.length > 0) {
      const completed = this.discordCompleted;
      const failed = this.discordFailed;
      this.discordCompleted = [];
      this.discordFailed = [];
      notifyQueueEmpty({ completed, failed }).catch((e) => log.warn(`Queue-empty notification failed: ${e}`));
    }
  }

  private async runJob(job: QueuedJob): Promise<void> {
    try {
      await this.processJob(job);
    } catch (error) {
      // Preparation (metadata, output paths, authentication) can fail before download starts.
      if (this.runningJobs.get(job.id)?.abortController.signal.aborted) {
        await jobQueue.cancel(job.id);
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      log.error(`Job #${job.id} failed: ${message}`);
      await jobQueue.fail(job.id, message, job.volumeId);
    } finally {
      this.runningJobs.delete(job.id);
    }
  }

  private async processJob(queuedJob: QueuedJob): Promise<void> {
    const plugin = registry.get(queuedJob.pluginId);
    if (!plugin) {
      await jobQueue.fail(queuedJob.id, `Plugin "${queuedJob.pluginId}" not found`, queuedJob.volumeId);
      return;
    }

    // Get volume info from DB
    let volumeData: typeof schema.volumes.$inferSelect | undefined;
    let libraryData: typeof schema.library.$inferSelect | undefined;

    if (queuedJob.volumeId) {
      volumeData = db
        .select()
        .from(schema.volumes)
        .where(eq(schema.volumes.id, queuedJob.volumeId))
        .get();

      if (volumeData?.libraryId) {
        libraryData = db
          .select()
          .from(schema.library)
          .where(eq(schema.library.id, volumeData.libraryId))
          .get();
      }
    }

    if (!volumeData || !libraryData) {
      await jobQueue.fail(queuedJob.id, "Volume or library data not found", queuedJob.volumeId);
      return;
    }

    // Build download job
    const volumeMeta = volumeData.metadata ? JSON.parse(volumeData.metadata) : {};
    const displayGenres: string[] = libraryData.displayGenres
      ? JSON.parse(libraryData.displayGenres)
      : [];
    const { outputDir, zipPath } = resolveOutputPath({
      plugin: queuedJob.pluginId,
      title: libraryData.title,
      volume: volumeData.volumeNum,
      unit: volumeData.unit ?? "vol",
      author: libraryData.author ?? undefined,
      tags: displayGenres,
    });

    // A path template need not include the provider. Reserve before the first await.
    for (const active of this.runningJobs.values()) {
      if (active.outputDir === outputDir || active.zipPath === volumeData.filePath) {
        jobQueue.defer(queuedJob.id);
        return;
      }
    }
    const abortController = new AbortController();
    this.runningJobs.set(queuedJob.id, { abortController, outputDir, zipPath });

    // Remove old download if path has changed (e.g. template was updated)
    if (volumeData.filePath && volumeData.filePath !== zipPath) {
      await removeOldDownload(volumeData.filePath);
    }

    const downloadJob: DownloadJob = {
      jobId: queuedJob.id,
      titleId: libraryData.titleId,
      volume: volumeData.volumeNum,
      readerUrl: volumeMeta.readerUrl ?? "",
      contentKey: volumeMeta.contentKey ?? "",
      outputDir,
    };

    // Get session from account (with auto re-login if invalid)
    let session: SessionData | null = null;
    if (queuedJob.accountId && plugin.auth) {
      const account = db
        .select()
        .from(schema.accounts)
        .where(eq(schema.accounts.id, queuedJob.accountId))
        .get();

      if (account) {
        const auth = queuedJob.pluginId === "booklive" ? new BookLiveAuth() : plugin.auth;
        // Try loading existing session
        let sessionValid = false;
        if (account.cookiePath) {
          const loaded = await auth.loadSession(account.cookiePath);
          if (loaded) {
            sessionValid = await auth.validateSession();
          }
        }

        const canAutoRelogin = plugin.manifest?.loginMethods?.includes("credentials") ?? false;

        if (sessionValid) {
          session = auth.getSession();
        } else if (canAutoRelogin) {
          // Re-login only if plugin supports credentials-based login
          log.info(`Session invalid for account #${account.id}, re-logging in...`);
          if (!account.credentials) {
            throw new Error("認証情報が保存されていません。アカウント設定からログインしてください");
          }
          const credentials = JSON.parse(account.credentials);
          const success = await auth.login(credentials);
          if (!success) {
            throw new Error("ログインに失敗しました。認証情報を確認してください");
          }
          if (account.cookiePath) {
            const fs = await import("fs/promises");
            const path = await import("path");
            await fs.mkdir(path.dirname(account.cookiePath), { recursive: true });
            await auth.saveSession(account.cookiePath);
            log.info(`Re-login successful for account #${account.id}`);
          }
          session = auth.getSession();
        } else {
          throw new Error("セッションが無効です。アカウント設定からログインしてください");
        }
      }
    }

    if (abortController.signal.aborted) {
      await jobQueue.cancel(queuedJob.id);
      return;
    }

    try {
      if (queuedJob.pluginId === "booklive" && volumeData.availabilityReason === "free") {
        const current = await refreshBookLiveVolume(
          plugin.availabilityChecker!, libraryData.titleId, volumeData.volumeNum, session, volumeMeta,
        );
        if (abortController.signal.aborted) {
          await jobQueue.cancel(queuedJob.id);
          return;
        }
        downloadJob.readerUrl = current.metadata.readerUrl;
        downloadJob.contentKey = current.metadata.contentKey;
        db.update(schema.volumes)
          .set({
            metadata: JSON.stringify(current.metadata),
            availabilityReason: current.reason,
            checkedAt: new Date().toISOString(),
          })
          .where(eq(schema.volumes.id, volumeData.id))
          .run();
      }

      const generator = plugin.downloader.download(downloadJob, session);

      for await (const progress of generator) {
        // Check if cancelled
        if (abortController.signal.aborted) {
          await generator.return(undefined as any);
          await this.cleanupPartialDownload(outputDir, zipPath);
          await jobQueue.cancel(queuedJob.id);
          log.info(`Job #${queuedJob.id} cancelled`);
          return;
        }

        await jobQueue.updateProgress(queuedJob.id, progress.progress, progress.message);

        if (progress.phase === "error") {
          await jobQueue.fail(queuedJob.id, progress.message, queuedJob.volumeId);
          return;
        }
      }

      // Zip the downloaded pages
      log.info(`Job #${queuedJob.id} zipping to ${zipPath}`);
      await zipAndCleanup(outputDir, zipPath);

      // Keep the provider busy until the ZIP is ready and its size is known.
      const stat = await fs.stat(zipPath).catch(() => null);
      await jobQueue.complete(queuedJob.id, queuedJob.volumeId);
      db.update(schema.volumes)
        .set({
          filePath: zipPath,
          fileSize: stat?.size ?? null,
          downloadedAt: new Date().toISOString(),
        })
        .where(eq(schema.volumes.id, queuedJob.volumeId!))
        .run();

      log.info(`Job #${queuedJob.id} completed`);

      if (queuedJob.source === "discord") {
        this.discordCompleted.push({
          title: libraryData.title,
          volume: volumeData.volumeNum,
          unit: volumeData.unit ?? "vol",
          filePath: zipPath,
        });
        resolvePendingReply(queuedJob.volumeId!, {
          success: true,
          filePath: zipPath,
          fileSize: stat?.size ?? undefined,
        }).catch((e) => log.warn(`Failed to resolve pending reply: ${e}`));
      }
    } catch (error) {
      if (abortController.signal.aborted) {
        await this.cleanupPartialDownload(outputDir, zipPath);
        await jobQueue.cancel(queuedJob.id);
        log.info(`Job #${queuedJob.id} cancelled`);
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      const maxJobRetries = getSettingValue<number>("download.jobRetryCount") ?? 1;

      if (queuedJob.retryCount < maxJobRetries) {
        log.warn(`Job #${queuedJob.id} failed: ${message}, scheduling retry (${queuedJob.retryCount + 1}/${maxJobRetries})`);
        await this.cleanupPartialDownload(outputDir, zipPath);
        await jobQueue.retry(queuedJob.id);
      } else {
        log.error(`Job #${queuedJob.id} failed: ${message} (no retries left)`);
        await jobQueue.fail(queuedJob.id, message, queuedJob.volumeId);

        if (queuedJob.source === "discord") {
          this.discordFailed.push({
            title: libraryData?.title ?? "Unknown",
            volume: volumeData?.volumeNum ?? 0,
            unit: volumeData?.unit ?? "vol",
            error: message,
          });

          if (queuedJob.volumeId) {
            resolvePendingReply(queuedJob.volumeId, {
              success: false,
              error: message,
            }).catch((e) => log.warn(`Failed to resolve pending reply: ${e}`));
          }

          notifyDownloadError({
            title: libraryData?.title ?? "Unknown",
            volume: volumeData?.volumeNum ?? 0,
            unit: volumeData?.unit ?? "vol",
            plugin: queuedJob.pluginId,
            error: message,
          }).catch((e) => log.warn(`Download-error notification failed: ${e}`));
        }
      }
    }
  }

  private async cleanupPartialDownload(outputDir: string, zipPath?: string): Promise<void> {
    try {
      await fs.rm(outputDir, { recursive: true, force: true });
      if (zipPath) {
        await fs.rm(zipPath, { force: true }).catch(() => {});
      }
      log.info(`Cleaned up partial download: ${outputDir}`);
    } catch (err) {
      log.warn(`Failed to clean up ${outputDir}: ${err}`);
    }
  }
}

export const worker = new Worker();
