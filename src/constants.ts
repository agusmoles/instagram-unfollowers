import { ScanningFilter, State } from "./model/app";

export const INSTAGRAM_HOSTNAME = "www.instagram.com";

// Public web client identifiers Instagram's own frontend sends on /api/v1 calls.
export const INSTAGRAM_WEB_APP_ID = "936619743392459";
// Updated from "129477" to "359341" (Oct 2026): old value causes HTML fallback.
export const INSTAGRAM_ASBD_ID = "359341";

export const DEFAULT_USERS_PER_SEARCH_CYCLE = 50;
export const FOLLOWING_PAGE_SAFETY_LIMIT = 2000;
export const FOLLOWERS_PAGE_SAFETY_LIMIT = 2000;
export const CHECKS_BEFORE_LONG_SLEEP = 15;
export const RATE_LIMIT_COOLDOWN_SECONDS = 30;
export const BLOCKED_UNTIL_STORAGE_KEY = "iu_blocked_until";
export const BLOCKED_COOLDOWN_MS = 10 * 60 * 1000;

export const INITIAL_SCANNING_STATE: State = {
  status: "scanning",
  searchTerm: "",
  percentage: 0,
  results: [],
  selectedResults: [],
  filters: ["nonFollowers"],
};

export const FILTERS: ScanningFilter[] = [
  "followers",
  "nonFollowers",
  "newNonFollowers",
  "verified",
  "private",
];

export const FILTERS_NAMES: Record<ScanningFilter, string> = {
  followers: "Show Followers",
  newNonFollowers: "Show New Non Followers",
  nonFollowers: "Show Non Followers",
  verified: "Show Verified",
  private: "Show Private",
};
