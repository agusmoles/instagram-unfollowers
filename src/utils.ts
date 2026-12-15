import {
  BLOCKED_UNTIL_STORAGE_KEY,
  DEFAULT_USERS_PER_SEARCH_CYCLE,
  INSTAGRAM_ASBD_ID,
  INSTAGRAM_WEB_APP_ID,
} from "./constants";
import { Node } from "./model/user";

export function assertUnreachable(_value: never): never {
  throw new Error("Statement should be unreachable");
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function getCookie(name: string): string | null {
  const value = `; ${document.cookie}`;
  const parts = value.split(`; ${name}=`);
  if (parts.length !== 2) return null;

  return parts.pop()?.split(";").shift() ?? null;
}

export function getBlockedUntil(): number {
  try {
    const raw = localStorage.getItem(BLOCKED_UNTIL_STORAGE_KEY);
    const parsed = raw ? Number(raw) : 0;
    return Number.isFinite(parsed) ? parsed : 0;
  } catch {
    return 0;
  }
}

export function setBlockedUntil(timestampMs: number): void {
  try {
    localStorage.setItem(BLOCKED_UNTIL_STORAGE_KEY, String(timestampMs));
  } catch {
    // Storage unavailable; skip persisting cooldown.
  }
}

// --- Headers instagram.com's web client sends on /api/v1 calls ---
const WWW_CLAIM_STORAGE_KEY = "www-claim-v2";
let wwwClaim: string | null = null;

function getWwwClaim(): string {
  if (wwwClaim === null) {
    try {
      wwwClaim = sessionStorage.getItem(WWW_CLAIM_STORAGE_KEY) || "0";
    } catch {
      wwwClaim = "0";
    }
  }
  return wwwClaim;
}

export function rememberWwwClaim(response: Response): void {
  const claim = response.headers.get("x-ig-set-www-claim");
  if (claim) {
    wwwClaim = claim;
    try {
      sessionStorage.setItem(WWW_CLAIM_STORAGE_KEY, claim);
    } catch {
      // Storage unavailable; in-memory copy is enough.
    }
  }
}

// Three 6-char base36 groups, generated once per page load.
const webSessionId = [0, 0, 0]
  .map(() => Math.random().toString(36).slice(2, 8).padEnd(6, "0"))
  .join(":");

export function instagramApiHeaders(
  extra: Record<string, string> = {}
): Record<string, string> {
  const csrftoken = getCookie("csrftoken") || "";
  const headers: Record<string, string> = {
    "X-IG-App-ID": INSTAGRAM_WEB_APP_ID,
    "X-ASBD-ID": INSTAGRAM_ASBD_ID,
    "X-IG-WWW-Claim": getWwwClaim(),
    "X-Web-Session-ID": webSessionId,
    "X-Requested-With": "XMLHttpRequest",
    Accept: "*/*",
    ...extra,
  };
  if (csrftoken) {
    headers["X-CSRFToken"] = csrftoken;
  }
  return headers;
}

export type FriendshipsListKind = "following" | "followers";

export interface RawFriendshipUser {
  readonly pk: string | number;
  readonly pk_id?: string;
  readonly id?: string | number;
  readonly username: string;
  readonly full_name?: string;
  readonly profile_pic_url: string;
  readonly is_private?: boolean;
  readonly is_verified?: boolean;
}

export interface FriendshipsPage {
  readonly users?: readonly RawFriendshipUser[];
  readonly next_max_id?: string;
  readonly has_more?: boolean;
}

export function friendshipsUrlGenerator(
  kind: FriendshipsListKind,
  maxId?: string,
  count: number = DEFAULT_USERS_PER_SEARCH_CYCLE,
  userId?: string
): string {
  const targetId = userId ?? getCookie("ds_user_id") ?? "";
  const base = `https://www.instagram.com/api/v1/friendships/${encodeURIComponent(
    targetId
  )}/${kind}/?count=${count}&search_surface=follow_list_page`;
  return maxId === undefined
    ? base
    : `${base}&max_id=${encodeURIComponent(maxId)}`;
}

export class InstagramApiError extends Error {
  readonly status: number;
  readonly notJson: boolean;

  constructor(status: number, message: string, notJson = false) {
    super(message);
    Object.setPrototypeOf(this, InstagramApiError.prototype);
    this.name = "InstagramApiError";
    this.status = status;
    this.notJson = notJson;
  }
}

async function fetchFriendshipsPageFromUrl(
  url: string,
  headers?: Record<string, string>
): Promise<FriendshipsPage> {
  const response = await fetch(url, {
    credentials: "same-origin",
    headers: headers ?? instagramApiHeaders(),
  });
  rememberWwwClaim(response);
  const contentType = response.headers.get("content-type") || "";
  const text = await response.text().catch(() => "");
  const describe = () =>
    `Instagram returned HTTP ${response.status} (${
      contentType || "no content-type"
    }, redirected ${response.redirected}, final URL ${response.url}) for ${url}`;
  if (!response.ok) {
    throw new InstagramApiError(response.status, describe());
  }
  let data: Record<string, unknown>;
  try {
    if (!/json/i.test(contentType)) {
      throw new Error("not JSON");
    }
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new InstagramApiError(response.status, describe(), true);
  }
  if (data?.status === "fail" || (!data?.users && data?.message)) {
    throw new InstagramApiError(
      response.status,
      typeof data?.message === "string"
        ? data.message
        : `Instagram returned failure status for ${url}`
    );
  }
  return data as unknown as FriendshipsPage;
}

export async function fetchFriendshipsPage(
  kind: FriendshipsListKind,
  maxId?: string,
  count?: number,
  userId?: string
): Promise<FriendshipsPage> {
  return fetchFriendshipsPageFromUrl(
    friendshipsUrlGenerator(kind, maxId, count, userId)
  );
}

export function rawFriendshipUserToUserNode(
  raw: RawFriendshipUser,
  followsViewer: boolean
): Node {
  return {
    id: String(raw.pk_id ?? raw.pk),
    username: raw.username,
    full_name: raw.full_name ?? "",
    profile_pic_url: raw.profile_pic_url,
    is_private: raw.is_private ?? false,
    is_verified: raw.is_verified ?? false,
    followed_by_viewer: true,
    requested_by_viewer: false,
    follows_viewer: followsViewer,
  };
}

export interface FollowerIndex {
  readonly ids: Set<string>;
  readonly usernames: Set<string>;
}

export function createFollowerIndex(): FollowerIndex {
  return {
    ids: new Set<string>(),
    usernames: new Set<string>(),
  };
}

export function extractUserIdentities(user: RawFriendshipUser): {
  readonly ids: readonly string[];
  readonly username: string;
} {
  const ids: string[] = [];
  if (user.pk !== undefined && user.pk !== null) {
    const s = String(user.pk).trim();
    if (s) ids.push(s);
  }
  if (user.pk_id) {
    const s = String(user.pk_id).trim();
    if (s && !ids.includes(s)) ids.push(s);
  }
  if (user.id !== undefined && user.id !== null) {
    const s = String(user.id).trim();
    if (s && !ids.includes(s)) ids.push(s);
  }
  const username = (user.username ?? "").trim().toLowerCase();
  return { ids, username };
}

export function addFollowerToIndex(
  index: FollowerIndex,
  user: RawFriendshipUser
): void {
  const { ids, username } = extractUserIdentities(user);
  for (const id of ids) {
    index.ids.add(id);
  }
  if (username) {
    index.usernames.add(username);
  }
}

export function isUserInFollowerIndex(
  index: FollowerIndex,
  user: RawFriendshipUser
): boolean {
  const { ids, username } = extractUserIdentities(user);
  if (ids.some((id) => index.ids.has(id))) return true;
  if (username && index.usernames.has(username)) return true;
  return false;
}

export function deduplicateUsersById(
  users: readonly Node[],
  seenIds = new Set<string>()
): Node[] {
  return users.filter((user) => {
    if (seenIds.has(user.id)) return false;
    seenIds.add(user.id);
    return true;
  });
}

export type UnfollowOutcome = "unfollowed" | "failed" | "blocked";

export interface UnfollowResult {
  readonly outcome: UnfollowOutcome;
  readonly detail: string;
}

interface WebSessionTokens {
  readonly fbDtsg: string;
  readonly lsd: string;
  readonly revision?: string;
}

let cachedWebSessionTokens: WebSessionTokens | null = null;

function tokensFromHtml(html: string): WebSessionTokens | null {
  const fbDtsg =
    /"DTSGInitialData",\[\],\{"token":"([^"]+)"/.exec(html)?.[1] ??
    /"dtsg":\{"token":"([^"]+)"/.exec(html)?.[1];
  const lsd = /"LSD",\[\],\{"token":"([^"]+)"/.exec(html)?.[1];
  if (!fbDtsg || !lsd) return null;
  return { fbDtsg, lsd, revision: /"client_revision":(\d+)/.exec(html)?.[1] };
}

export async function getWebSessionTokens(): Promise<WebSessionTokens | null> {
  if (cachedWebSessionTokens !== null) {
    return cachedWebSessionTokens;
  }
  try {
    const req = (
      window as unknown as {
        require?: (name: string) => Record<string, unknown> | undefined;
      }
    ).require;
    if (typeof req === "function") {
      const fbDtsg = req("DTSGInitialData")?.token;
      const lsd = req("LSD")?.token;
      if (typeof fbDtsg === "string" && typeof lsd === "string") {
        const revision = String(req("SiteData")?.client_revision ?? "");
        cachedWebSessionTokens = {
          fbDtsg,
          lsd,
          revision: revision || undefined,
        };
        return cachedWebSessionTokens;
      }
    }
  } catch {
    // Module registry unavailable; fall back to HTML.
  }
  cachedWebSessionTokens = tokensFromHtml(document.documentElement.innerHTML);
  if (cachedWebSessionTokens === null) {
    try {
      const res = await fetch("https://www.instagram.com/", {
        credentials: "same-origin",
      });
      cachedWebSessionTokens = tokensFromHtml(await res.text());
    } catch {
      console.warn("Could not load Instagram session tokens");
    }
  }
  return cachedWebSessionTokens;
}

export function jazoest(fbDtsg: string): string {
  let sum = 0;
  for (let i = 0; i < fbDtsg.length; i++) {
    sum += fbDtsg.charCodeAt(i);
  }
  return `2${sum}`;
}

export function findFriendshipStatus(
  node: unknown
): Record<string, unknown> | undefined {
  if (node === null || typeof node !== "object") {
    return undefined;
  }
  const record = node as Record<string, unknown>;
  if (
    record.friendship_status &&
    typeof record.friendship_status === "object"
  ) {
    return record.friendship_status as Record<string, unknown>;
  }
  for (const value of Object.values(record)) {
    const found = findFriendshipStatus(value);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

export async function isStillFollowing(user: {
  readonly id: string;
  readonly username: string;
}): Promise<boolean | null> {
  const viewerId = getCookie("ds_user_id");
  if (viewerId === null) {
    return null;
  }
  const url = `https://www.instagram.com/api/v1/friendships/${encodeURIComponent(
    viewerId
  )}/following/?count=12&query=${encodeURIComponent(
    user.username
  )}&search_surface=follow_list_page`;
  try {
    const page = await fetchFriendshipsPageFromUrl(url);
    const target = user.username.toLowerCase();
    return (page.users ?? []).some((u) => {
      const { ids, username } = extractUserIdentities(u);
      return ids.includes(user.id) || username === target;
    });
  } catch {
    console.warn("Could not verify unfollow status");
    return null;
  }
}

export async function unfollowUser(
  user: { readonly id: string; readonly username: string },
  csrftoken: string
): Promise<UnfollowResult> {
  const tokens = await getWebSessionTokens();
  if (tokens === null) {
    return {
      outcome: "failed",
      detail: "could not find the fb_dtsg/lsd session tokens on the page",
    };
  }
  const body = new URLSearchParams({
    container_module: "profile",
    nav_chain: "PolarisProfilePostsTabRoot:profilePage:1:via_cold_start",
    user_id: user.id,
    jazoest: jazoest(tokens.fbDtsg),
    fb_dtsg: tokens.fbDtsg,
  });
  const extra: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    "X-CSRFToken": csrftoken,
  };
  if (tokens.revision) {
    extra["X-Instagram-AJAX"] = tokens.revision;
  }

  const res = await fetch(
    `https://www.instagram.com/api/v1/friendships/destroy/${encodeURIComponent(
      user.id
    )}/`,
    {
      headers: instagramApiHeaders(extra),
      method: "POST",
      credentials: "same-origin",
      body: body.toString(),
    }
  );
  rememberWwwClaim(res);
  const text = await res.text().catch(() => "");
  let data: Record<string, unknown> | null = null;
  try {
    data = JSON.parse(text.replace(/^for \(;;\);/, "")) as Record<
      string,
      unknown
    >;
  } catch {
    // Non-JSON response handled below.
  }

  const errorText =
    JSON.stringify(data?.errors ?? data?.error ?? "") +
    ` ${String(data?.message ?? "")} ${String(data?.errorSummary ?? "")}`;
  const isActionBlocked =
    res.status === 429 ||
    data?.spam === true ||
    /feedback_required|checkpoint|action_blocked|try again later|rate limit/i.test(
      errorText
    );
  if (isActionBlocked) {
    return {
      outcome: "blocked",
      detail: `HTTP ${res.status}: ${errorText.trim()}`,
    };
  }
  if (
    !res.ok ||
    data === null ||
    data.errors ||
    data.error ||
    data.status !== "ok"
  ) {
    return {
      outcome: "failed",
      detail:
        data === null
          ? `HTTP ${res.status}, non-JSON response`
          : `HTTP ${res.status}, status=${String(data.status ?? "unknown")}`,
    };
  }

  const fs = findFriendshipStatus(data);
  if (fs && (fs.following === true || fs.outgoing_request === true)) {
    return {
      outcome: "failed",
      detail: "Instagram answered but friendship_status still shows following",
    };
  }
  if (fs && fs.following === false) {
    return { outcome: "unfollowed", detail: "confirmed" };
  }

  const stillFollowing = await isStillFollowing(user);
  if (stillFollowing === true) {
    return {
      outcome: "failed",
      detail:
        "Instagram answered but the account is still in your following list",
    };
  }
  if (stillFollowing === null) {
    return {
      outcome: "failed",
      detail: "Instagram answered but the unfollow could not be confirmed",
    };
  }
  return { outcome: "unfollowed", detail: "confirmed" };
}

export function isNewUnfollower(
  prevOldIUResults: Node[],
  result: Node
): boolean {
  return (
    prevOldIUResults.some(
      (oldResult) => oldResult.id === result.id && oldResult.follows_viewer
    ) && !result.follows_viewer
  );
}

export function isNewFollower(prevOldIUResults: Node[], result: Node): boolean {
  return (
    prevOldIUResults.some(
      (oldResult) => oldResult.id === result.id && !oldResult.follows_viewer
    ) && result.follows_viewer
  );
}
