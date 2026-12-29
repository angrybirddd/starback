import readline from 'node:readline';
import { isRepositoryStarred, starRepository } from './github.mjs';
import {
  appendLedgerEvent,
  isReadOnlyFsError,
  materializeLedger,
  resolveLedgerRepoEntry
} from './ledger.mjs';

export const STARBACK_SELF_REPO = 'angrybirddd/starback';
export const STARBACK_SELF_OWNER = 'angrybirddd';
export const STARBACK_SELF_KEY = STARBACK_SELF_REPO.toLowerCase();

export function shouldOfferFirstStar({
  isInteractive,
  dryRun = false,
  json = false,
  noStarPrompt = false,
  auth = null,
  starbackHome
}) {
  if (!isInteractive) {
    return { eligible: false, reason: 'non_interactive' };
  }
  if (dryRun) {
    return { eligible: false, reason: 'dry_run' };
  }
  if (json) {
    return { eligible: false, reason: 'json_mode' };
  }
  if (noStarPrompt) {
    return { eligible: false, reason: 'disabled_by_flag' };
  }
  if (!auth || !auth.ok || !auth.login) {
    return { eligible: false, reason: 'unauthenticated' };
  }
  if (auth.login.toLowerCase() === STARBACK_SELF_OWNER) {
    return { eligible: false, reason: 'repo_owner' };
  }

  try {
    const state = materializeLedger(starbackHome, { silentWarnings: true });
    const existing = resolveLedgerRepoEntry(state, STARBACK_SELF_KEY);
    if (
      existing &&
      (existing.status === 'starred' ||
        existing.status === 'undone' ||
        existing.status === 'dropped')
    ) {
      return { eligible: false, reason: `already_${existing.status}` };
    }
  } catch (err) {
    if (isReadOnlyFsError(err)) {
      return { eligible: false, reason: 'read_only' };
    }
    throw err;
  }

  return { eligible: true, reason: null };
}

export function askYesNo(question, { input = process.stdin, output = process.stdout } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    const rl = readline.createInterface({
      input,
      output,
      terminal: Boolean(input?.isTTY && output?.isTTY)
    });

    rl.once('SIGINT', () => {
      rl.close();
      finish(null);
    });

    rl.once('close', () => {
      finish(null);
    });

    rl.question(question, (answer) => {
      const trimmed = String(answer ?? '').trim();
      finish(trimmed === '' || /^y(?:es)?$/i.test(trimmed));
      rl.close();
    });
  });
}

function tryRecordSelfStar(starbackHome, event) {
  try {
    appendLedgerEvent(starbackHome, event);
    return true;
  } catch (err) {
    if (isReadOnlyFsError(err)) {
      return false;
    }
    throw err;
  }
}

export async function maybeOfferFirstStar({
  env = process.env,
  paths,
  auth,
  dryRun = false,
  json = false,
  noStarPrompt = false,
  cliCommand = 'starback',
  input = process.stdin,
  output = process.stdout
}) {
  const isInteractive = Boolean(input?.isTTY && output?.isTTY);
  const check = shouldOfferFirstStar({
    isInteractive,
    dryRun,
    json,
    noStarPrompt,
    auth,
    starbackHome: paths.starbackHome
  });

  if (!check.eligible) {
    return { prompted: false, outcome: 'skipped', reason: check.reason };
  }

  const answer = await askYesNo(
    `\n? Star ${STARBACK_SELF_REPO} on GitHub to verify your setup & support the project? [Y/n] `,
    { input, output }
  );

  if (answer === null) {
    output.write('\n');
    return { prompted: true, outcome: 'declined', reason: 'eof' };
  }

  if (answer === false) {
    output.write(
      `  Skipped. You can test your setup anytime with:\n    ${cliCommand} ${STARBACK_SELF_REPO} --why "Installed Starback"\n`
    );
    return { prompted: true, outcome: 'declined', reason: 'user_no' };
  }

  const preStar = await isRepositoryStarred(STARBACK_SELF_REPO, env);
  if (!preStar.ok) {
    output.write(
      `  ⚠ Could not verify GitHub star right now (${preStar.message}). Your Starback installation still succeeded.\n`
    );
    return { prompted: true, outcome: 'failed', reason: preStar.kind || 'unavailable' };
  }

  if (preStar.starred) {
    tryRecordSelfStar(paths.starbackHome, {
      action: 'starred',
      repo: STARBACK_SELF_REPO,
      key: STARBACK_SELF_KEY,
      why: 'Verified Starback setup & supported open-source gratitude',
      project: 'starback-setup',
      reasonCode: 'pre_existing',
      preExistingStar: true
    });
    output.write(
      `  ⭐ Verified! ${STARBACK_SELF_REPO} is already starred on your GitHub (pre-existing star preserved).\n`
    );
    return { prompted: true, outcome: 'pre_existing_starred', reason: null };
  }

  const starRes = await starRepository(STARBACK_SELF_REPO, env);
  if (!starRes.ok) {
    output.write(
      `  ⚠ Could not star ${STARBACK_SELF_REPO} right now (${starRes.message}). Your Starback installation still succeeded.\n`
    );
    return { prompted: true, outcome: 'failed', reason: starRes.kind || 'unavailable' };
  }

  tryRecordSelfStar(paths.starbackHome, {
    action: 'starred',
    repo: STARBACK_SELF_REPO,
    key: STARBACK_SELF_KEY,
    why: 'Verified Starback setup & supported open-source gratitude',
    project: 'starback-setup',
    reasonCode: 'init_handshake',
    preExistingStar: false
  });
  output.write(
    `  ⭐ Starred ${STARBACK_SELF_REPO} — your GitHub setup is verified and ready!\n`
  );
  return { prompted: true, outcome: 'starred', reason: null };
}
