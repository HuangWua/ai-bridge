// Never run older code against a database that a candidate may have migrated.
// Operations are injected so the failure paths can be tested without launchd.
export async function recoverFailedInstall(state, operations) {
  const failures = [];
  const attempt = async (name) => {
    try { await operations[name](); return true; }
    catch { failures.push(name); return false; }
  };
  if(state.committed)return {mode:"committed-status-unconfirmed",failures};
  // A receipt can become visible at rename even when directory fsync then fails.
  // Only a confirmed absence allows stopping a candidate after release was attempted.
  if (state.releaseAttempted) {
    try {
      if (await operations.isCommitReleased() !== false) return { mode: "commit-unconfirmed", failures };
    } catch {
      return { mode: "commit-unconfirmed", failures: ["isCommitReleased"] };
    }
  }
  if (!state.mutationStarted) return { mode: "unchanged", failures };
  if (state.candidateStartAttempted) {
    const stopConfirmed = await attempt("stopCandidate");
    // Also prevent login/autorestart of the failed candidate. Preserve the
    // plist as evidence, even when stopping the running process was uncertain.
    const quarantined = state.newPlistInstalled ? await attempt("quarantinePlist") : true;
    return { mode: "manual-recovery", stopConfirmed, quarantined, failures };
  }
  // A failed activation may itself have failed to restore its backup. The
  // caller cannot prove the code snapshot identity, so do not restart it.
  if (state.runtimeActivationAttempted && !state.runtimeActivated) {
    return { mode: "manual-recovery", failures: ["activateRuntime"] };
  }
  if (state.newPlistInstalled && !await attempt("removeNewPlist")) return { mode: "manual-recovery", failures };
  if (state.runtimeActivated && !await attempt("restoreRuntime")) return { mode: "manual-recovery", failures };
  if (state.plistBackup && !await attempt("restorePlist")) return { mode: "manual-recovery", failures };
  if (operations.restoreConfig && !await attempt("restoreConfig")) return { mode: "manual-recovery", failures };
  if (operations.finishBeforeStart && !await attempt("finishBeforeStart")) return { mode: "manual-recovery", failures };
  if (!await attempt("restartPrevious")) return { mode: "manual-recovery", failures };
  return { mode: "restored-before-start", failures };
}
