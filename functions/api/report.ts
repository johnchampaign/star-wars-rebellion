// Cloudflare Pages Function — POST /api/report
//
// Receives a problem-report payload from the in-game "Report a problem"
// dialog and files a GitHub Issue against the configured repo. Mirrors the
// dev-only vite middleware (`/__report` in vite.config.ts) so the same
// client code works in dev and in production.
//
// Env vars (set in the Cloudflare Pages dashboard, Settings → Environment
// variables, *encrypted*):
//   SWR_BUGREPORT_TOKEN — GitHub Personal Access Token with `repo` scope
//                        (or `public_repo` if the bug-report repo is public)
//   SWR_BUGREPORT_REPO  — e.g. "johnchampaign/star-wars-rebellion"
//
// Token never reaches the client: this Function runs on Cloudflare's edge.

interface Env {
  SWR_BUGREPORT_TOKEN?: string;
  SWR_BUGREPORT_REPO?: string;
}

interface ReportBody {
  description?: string;
  userAgent?: string;
  timestamp?: string;
  reporterId?: string;
  humanSide?: string;
  aiSide?: string;
  /** True for an online game; its opponent may be a person (no aiSide). */
  online?: boolean;
  /** True once the game has ended (nothing left to hide). */
  gameOver?: boolean;
  /** Online against a person, including one whose seat the AI holds for now. */
  vsPerson?: boolean;
  // AI-config attribution. Every one of these changes how the AI plays, and the
  // open report queue is almost entirely AI-behavior reports — without them a
  // triager cannot tell which AI produced the behavior being described.
  build?: string;
  gameId?: string;
  empirePlanner?: boolean;
  huntOccupy?: boolean;
  sabotageClear?: boolean;
  missionOdds?: boolean;
  buildYield?: boolean;
  mctsPolicy?: boolean;
  mctsRebel?: boolean;
  canEncodeState?: boolean;
  state?: unknown;
  pending?: unknown;
  turnLog?: Array<{ turn: number; side?: string; kind: string; payload?: unknown }>;
  screenshotBase64?: string;
}

export const onRequestPost: PagesFunction<Env> = async (ctx) => {
  const { request, env } = ctx;
  let body: ReportBody;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'bad json' }, 400);
  }
  const description = (body.description || '').trim();
  if (!description) return json({ ok: false, error: 'empty description' }, 400);

  const token = env.SWR_BUGREPORT_TOKEN;
  const repo = env.SWR_BUGREPORT_REPO;
  if (!token || !repo) {
    return json({
      ok: false,
      error: 'server-not-configured',
      note: 'Cloudflare Pages env vars SWR_BUGREPORT_TOKEN / SWR_BUGREPORT_REPO are not set.',
    }, 500);
  }

  // Issues are public. In an unfinished online game against a person, the
  // reporter's own view (base, hands, face-down missions) would tell their
  // opponent everything, so keep only the description and labels. The dialog
  // leaves these out itself; this covers pages loaded before it did (#865).
  const hidden = body.online === true && body.gameOver !== true && (!body.aiSide || body.vsPerson === true);
  if (hidden) {
    body.state = undefined;
    body.pending = undefined;
    body.turnLog = undefined;
    body.screenshotBase64 = undefined;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

  // Every in-game report is filed with the repo owner's token, so GitHub shows
  // johnchampaign as the author of all of them. The from-game label says
  // otherwise, but labels don't render in GitHub's notification emails — which
  // is where these actually get read. #714 was mistaken for a self-filed
  // duplicate for exactly that reason. Put the provenance in the title, the one
  // field that survives every surface (email, gh issue list, web).
  //
  // The short reporter hash makes re-files by the same player obvious at a
  // glance: #676 and #714 were the same person escalating a wrong ruling, and
  // nothing in the queue showed it. Six chars is plenty to spot a repeat and
  // still meaningless to anyone else — and it's a pseudonymous ID that already
  // ships in the issue body, so this discloses nothing new.
  const reporterId = (body.reporterId || '').replace(/[^a-zA-Z0-9-]/g, '');
  const titleTag = reporterId ? `[player ${reporterId.slice(0, 6)}]` : '[player]';
  const title = `${titleTag} ${description.split('\n')[0].slice(0, 80) || 'Problem report'}`;

  // Commit screenshot first (if present) so the issue body can embed it.
  let screenshotRawUrl: string | null = null;
  if (body.screenshotBase64 && typeof body.screenshotBase64 === 'string') {
    try {
      const repoPath = `reports/screenshots/report-${stamp}.png`;
      const putResp = await fetch(`https://api.github.com/repos/${repo}/contents/${repoPath}`, {
        method: 'PUT',
        headers: ghHeaders(token),
        body: JSON.stringify({
          message: `Screenshot for problem report ${stamp}`,
          content: body.screenshotBase64,
        }),
      });
      if (putResp.ok) {
        const j: { content?: { download_url?: string } } = await putResp.json();
        screenshotRawUrl = j.content?.download_url ?? null;
      }
    } catch {
      /* non-fatal — issue still files without the screenshot */
    }
  }

  // Build the issue markdown body. Hidden HTML comment carries the reporter
  // ID so /api/my-responses can find this reporter's issues later. Don't
  // strip / sanitize — GitHub preserves HTML comments in issue bodies and
  // they're invisible in the rendered view.
  const reporterTag = reporterId ? `<!-- reporter:${reporterId} -->` : '';
  const opponentLabel = body.online && !body.aiSide ? 'online opponent: human'
    : `AI: ${body.aiSide || (body.humanSide === 'Rebel' ? 'Empire' : 'Rebel')}`;
  const sideLine = body.humanSide
    ? `\n\n**Reporter played: ${body.humanSide}** (${opponentLabel})`
    : '';
  const sections: string[] = [`${reporterTag}\n**What happened**\n\n${description}${sideLine}`];
  sections.push(
    `**Build / context**\n\n` +
    `- humanSide: \`${body.humanSide || 'unknown'}\`  (AI: \`${body.aiSide || (body.online ? 'none' : 'unknown')}\`)\n` +
    `- online: \`${body.online === undefined ? '?' : body.online}\`\n` +
    `- userAgent: \`${body.userAgent || ''}\`\n` +
    `- canEncodeState: \`${body.canEncodeState}\`\n` +
    `- build: \`${body.build || 'unknown'}\`\n` +
    `- gameId: \`${body.gameId || 'unknown'}\`\n` +
    `- AI config: ${aiConfigLine(body)}\n` +
    `- timestamp: \`${body.timestamp || ''}\`\n` +
    `- server-stamp: \`${stamp}\`` +
    (hidden ? '\n- state, log and screenshot left out: unfinished online game against a person' : '')
  );
  if (body.turnLog?.length) {
    const tail = body.turnLog.slice(-30).map((e) =>
      `t${e.turn} ${e.side || ''} ${e.kind} ${JSON.stringify(e.payload || '')}`.slice(0, 220)
    ).join('\n');
    sections.push(`**Last ${Math.min(30, body.turnLog.length)} log entries**\n\n\`\`\`\n${tail}\n\`\`\``);
  }
  if (body.state) {
    // Embed the DECODABLE snapshot (systems/factions/decks) but drop the verbose
    // turnLog nested inside it: the "Last 30 log entries" section already carries
    // the tail, and decode() reconstructs game state from the snapshot, not the
    // history. Dropping it keeps a late-game snapshot under GitHub's ~65KB issue
    // body limit so it stays decodable for live reproduction (#409: a late game
    // truncated mid-snapshot, making the stuck state impossible to replay).
    let stateForEmbed: unknown = body.state;
    try {
      const clone = JSON.parse(JSON.stringify(body.state));
      if (clone?.state?.turnLog) {
        clone.__turnLogEntriesDropped = clone.state.turnLog.length;
        clone.state.turnLog = [];
      }
      stateForEmbed = clone;
    } catch { /* fall back to the raw object */ }
    const stateJson = JSON.stringify(stateForEmbed, null, 2);
    const truncated = stateJson.length > 60_000
      ? stateJson.slice(0, 60_000) + '\n...(truncated — snapshot still over 60KB even without the turnLog)'
      : stateJson;
    sections.push(`**Game state**\n\n\`\`\`json\n${truncated}\n\`\`\``);
  }
  if (body.pending) {
    sections.push(`**Pending mid-resolution state**\n\n\`\`\`json\n${JSON.stringify(body.pending, null, 2)}\n\`\`\``);
  }
  if (screenshotRawUrl) {
    sections.push(`**Screenshot**\n\n![screenshot](${screenshotRawUrl})`);
  }
  const issueBody = sections.join('\n\n---\n\n');

  try {
    const resp = await fetch(`https://api.github.com/repos/${repo}/issues`, {
      method: 'POST',
      headers: ghHeaders(token),
      body: JSON.stringify({
        title,
        body: issueBody,
        labels: ['bug', 'from-game'],
      }),
    });
    if (!resp.ok) {
      const text = await resp.text();
      return json({
        ok: false,
        error: `GitHub ${resp.status}: ${text.slice(0, 400)}`,
      }, 502);
    }
    const issue: { html_url: string; number: number } = await resp.json();
    return json({ ok: true, url: issue.html_url, number: issue.number });
  } catch (err) {
    return json({ ok: false, error: String(err) }, 502);
  }
};


/** One-line summary of which AI knobs were active for the reported game.
 *  `undefined` (an older client that doesn't send the flag) renders as `?` so
 *  it's never confused with a recorded `false`. */
function aiConfigLine(body: ReportBody): string {
  const f = (v: boolean | undefined) => (v === undefined ? '?' : v ? 'on' : 'off');
  return `mcts=\`${f(body.mctsPolicy)}\` mctsRebel=\`${f(body.mctsRebel)}\` ` +
    `planner=\`${f(body.empirePlanner)}\` huntOccupy=\`${f(body.huntOccupy)}\` ` +
    `sabotageClear=\`${f(body.sabotageClear)}\` ` +
    `missionOdds=\`${f(body.missionOdds)}\` buildYield=\`${f(body.buildYield)}\``;
}

function ghHeaders(token: string): Record<string, string> {
  return {
    'Accept': 'application/vnd.github+json',
    'Authorization': `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
    // Required by GitHub API for some endpoints — provide a UA.
    'User-Agent': 'star-wars-rebellion-bug-reporter',
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
