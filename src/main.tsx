import React, { ChangeEvent, useEffect, useState } from "react";
// eslint-disable-next-line react/no-deprecated
import { render } from "react-dom";
import { ToastContainer, toast } from "react-toastify";
import {
  addFollowerToIndex,
  createFollowerIndex,
  deduplicateUsersById,
  fetchFriendshipsPage,
  FriendshipsListKind,
  FriendshipsPage,
  getBlockedUntil,
  getCookie,
  InstagramApiError,
  isNewFollower,
  isNewUnfollower,
  isUserInFollowerIndex,
  RawFriendshipUser,
  rawFriendshipUserToUserNode,
  setBlockedUntil,
  sleep,
  unfollowUser,
} from "./utils";
import { Node } from "./model/user";
import "react-toastify/dist/ReactToastify.css";
import "./styles/index.css";
import { State } from "./model/app";
import {
  BLOCKED_COOLDOWN_MS,
  CHECKS_BEFORE_LONG_SLEEP,
  DEFAULT_USERS_PER_SEARCH_CYCLE,
  FILTERS,
  FILTERS_NAMES,
  FOLLOWERS_PAGE_SAFETY_LIMIT,
  FOLLOWING_PAGE_SAFETY_LIMIT,
  INITIAL_SCANNING_STATE,
  INSTAGRAM_HOSTNAME,
  RATE_LIMIT_COOLDOWN_SECONDS,
} from "./constants";
import { useLocalStorage } from "./hooks/useLocalStorage";

function App() {
  const [state, setState] = useState<State>({ status: "initial" });
  const [oldResults, setOldResults] = useLocalStorage<null | Node[]>(
    "iu-old-results",
    null
  );
  const [unfollowedUsers, setUnfollowedUsers] = useLocalStorage<Node[]>(
    "iu-unfollowed-users",
    []
  );

  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (state.status === "initial" || state.percentage < 100) return;
      if (state.status === "scanning") {
        const oldResults = [...state.results];
        setOldResults(oldResults);
      }
      if (
        state.status === "unfollowing" &&
        state.selectedResults.length === state.unfollowLog.length
      )
        return;

      if (e) e.returnValue = "Changes you made may not be saved.";

      // For Safari
      return "Changes you made may not be saved.";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [state, setOldResults]);

  const handleScan = async () => {
    if (state.status !== "initial") return;

    const blockedUntil = getBlockedUntil();
    if (blockedUntil > Date.now()) {
      const waitSec = Math.ceil((blockedUntil - Date.now()) / 1000);
      toast.warning(
        `⏳ Instagram recently limited requests. Please wait ${waitSec}s before scanning again.`
      );
      return;
    }

    const viewerId = getCookie("ds_user_id");
    if (viewerId === null) {
      toast.error(
        "🙃 You don't appear to be logged in to Instagram. Please refresh or log in again."
      );
      return;
    }

    setState(INITIAL_SCANNING_STATE);

    const toastId = toast.info(
      "🔍 Step 1/2: Loading your followers so we can see who follows you back...",
      {
        autoClose: false,
        closeOnClick: false,
        draggable: false,
        progress: 0,
      }
    );

    const scanAccountChanged = new Error("Instagram account changed");
    const checkScanAccount = () => {
      if (getCookie("ds_user_id") !== viewerId) {
        throw scanAccountChanged;
      }
    };

    type PageResult =
      | { readonly ok: true; readonly page: FriendshipsPage }
      | { readonly ok: false; readonly blocked: boolean };

    const fetchPageWithRetry = async (
      kind: FriendshipsListKind,
      maxId?: string
    ): Promise<PageResult> => {
      let retries = 0;
      const maxRetries = 3;

      for (;;) {
        checkScanAccount();
        try {
          const page = await fetchFriendshipsPage(
            kind,
            maxId,
            DEFAULT_USERS_PER_SEARCH_CYCLE,
            viewerId
          );
          return { ok: true, page };
        } catch (e: unknown) {
          checkScanAccount();
          const apiErr = e instanceof InstagramApiError ? e : null;
          const message = e instanceof Error ? e.message : String(e ?? "");
          const isRateLimitOrSoftBlock =
            apiErr !== null &&
            (apiErr.status === 429 ||
              apiErr.notJson ||
              /feedback_required|checkpoint|rate limit|please wait/i.test(
                message
              ));
          const isNetworkError =
            e instanceof TypeError || /fetch|network/i.test(message);
          const isTransient = isRateLimitOrSoftBlock || isNetworkError;

          if (isTransient && retries < maxRetries) {
            retries++;
            const waitSeconds = isRateLimitOrSoftBlock
              ? RATE_LIMIT_COOLDOWN_SECONDS * retries
              : 5 * retries;
            for (let sec = waitSeconds; sec > 0; sec--) {
              checkScanAccount();
              toast.update(toastId, {
                render: isRateLimitOrSoftBlock
                  ? `⏳ Instagram asked us to slow down. Resuming in ${sec}s...`
                  : `⏳ Connection hiccup. Retrying in ${sec}s...`,
              });
              await sleep(1000);
            }
            continue;
          }

          console.error(`${kind} request failed:`, e);
          if (isRateLimitOrSoftBlock) {
            setBlockedUntil(Date.now() + BLOCKED_COOLDOWN_MS);
          }
          return { ok: false, blocked: isTransient };
        }
      }
    };

    let requestsSinceLongSleep = 0;
    const paceRequest = async () => {
      await sleep(Math.floor(Math.random() * 700) + 300);
      await sleep(Math.floor(Math.random() * 400) + 1000);

      requestsSinceLongSleep++;
      if (requestsSinceLongSleep >= CHECKS_BEFORE_LONG_SLEEP) {
        requestsSinceLongSleep = 0;
        toast.info(
          "😴 Pausing 10 seconds to stay under Instagram's limits...",
          {
            autoClose: 10_000,
          }
        );
        await sleep(10_000);
      }
    };

    const fetchList = async (
      kind: FriendshipsListKind,
      pageSafetyLimit: number,
      onPageUsers: (pageUsers: readonly RawFriendshipUser[]) => Promise<boolean>
    ): Promise<boolean> => {
      let maxId: string | undefined;
      let pagesFetched = 0;

      for (;;) {
        const result = await fetchPageWithRetry(kind, maxId);
        checkScanAccount();
        if (!result.ok) {
          console.error(`Stopping ${kind} scan early.`);
          return false;
        }
        const page = result.page;
        const pageUsers = page.users ?? [];

        if (!(await onPageUsers(pageUsers))) {
          return false;
        }

        const hasMore = Boolean(page.next_max_id) && page.has_more !== false;
        if (!hasMore || pageUsers.length === 0) {
          return true;
        }

        pagesFetched += 1;
        if (pagesFetched >= pageSafetyLimit) {
          console.error(
            `Stopping ${kind} scan early: hit safety limit of ${pageSafetyLimit} pages.`
          );
          return false;
        }
        if (page.next_max_id === maxId) {
          console.error(
            `Stopping ${kind} scan early: Instagram returned the same page cursor twice.`
          );
          return false;
        }
        maxId = page.next_max_id;
        await paceRequest();
      }
    };

    try {
      // Phase 1: Fetch and index all followers so follows_viewer is exact.
      const followerIndex = createFollowerIndex();
      let followersCount = 0;

      const followersCompleted = await fetchList(
        "followers",
        FOLLOWERS_PAGE_SAFETY_LIMIT,
        async (pageUsers) => {
          for (const user of pageUsers) {
            addFollowerToIndex(followerIndex, user);
            followersCount++;
          }
          const followersProgress = Math.min(
            49,
            Math.round(50 * (1 - 1 / (1 + followersCount / 150)))
          );
          setState((prevState) =>
            prevState.status === "scanning"
              ? { ...prevState, percentage: followersProgress }
              : prevState
          );
          toast.update(toastId, {
            render: `🔍 Step 1/2: Loaded ${followersCount} followers...`,
            progress: followersProgress / 100,
          });
          return true;
        }
      );
      checkScanAccount();

      if (!followersCompleted) {
        toast.update(toastId, {
          render:
            "❌ Couldn't load your full followers list, so the scan was stopped to avoid marking real followers as non-followers. Please try again in a few minutes.",
          type: "error",
          autoClose: 8000,
          progress: 0,
        });
        setState({ status: "initial" });
        return;
      }

      setState((prevState) =>
        prevState.status === "scanning"
          ? { ...prevState, percentage: 50 }
          : prevState
      );
      toast.update(toastId, {
        render: `🔍 Step 2/2: Checking who you follow against your ${followersCount} followers...`,
        progress: 0.5,
      });

      // Phase 2: Walk following list and classify each account against followerIndex.
      const results: Node[] = [];
      const seenIds = new Set<string>();
      let checkedCount = 0;

      const followingCompleted = await fetchList(
        "following",
        FOLLOWING_PAGE_SAFETY_LIMIT,
        async (pageUsers) => {
          const batch = pageUsers.map((user) =>
            rawFriendshipUserToUserNode(
              user,
              isUserInFollowerIndex(followerIndex, user)
            )
          );
          checkedCount += pageUsers.length;
          const uniqueBatch = deduplicateUsersById(batch, seenIds);
          results.push(...uniqueBatch);

          const followingProgress = Math.min(
            99,
            50 + Math.round(50 * (1 - 1 / (1 + checkedCount / 150)))
          );
          setState((prevState) =>
            prevState.status === "scanning"
              ? {
                  ...prevState,
                  percentage: followingProgress,
                  results: [...results],
                }
              : prevState
          );
          toast.update(toastId, {
            render: `🔍 Step 2/2: Checked ${checkedCount} accounts you follow...`,
            progress: followingProgress / 100,
          });
          return true;
        }
      );
      checkScanAccount();

      if (!followingCompleted && checkedCount === 0) {
        toast.update(toastId, {
          render:
            "❌ Couldn't load the accounts you follow. Please try again in a few minutes.",
          type: "error",
          autoClose: 8000,
          progress: 0,
        });
        setState({ status: "initial" });
        return;
      }

      setState((prevState) =>
        prevState.status === "scanning"
          ? { ...prevState, percentage: 100, results: [...results] }
          : prevState
      );

      if (followingCompleted) {
        const nonFollowersCount = results.filter(
          (user) => !user.follows_viewer
        ).length;
        toast.update(toastId, {
          render: `✅ Done! Checked ${results.length} accounts you follow (${nonFollowersCount} don't follow you back).`,
          type: "success",
          autoClose: 5000,
          progress: 1,
        });

        setOldResults((prevOldIUResults) => {
          if (prevOldIUResults === null) return results;
          const newUnfollowers = results.filter((result) =>
            isNewUnfollower(prevOldIUResults, result)
          );
          const newFollowers = results.filter((result) =>
            isNewFollower(prevOldIUResults, result)
          );

          if (newUnfollowers.length === 0 && newFollowers.length === 0) {
            toast.success("🤓 No new unfollowers or followers found", {
              autoClose: false,
            });
          } else {
            toast.success(
              `😮 Found ${newUnfollowers.length} new unfollowers and ${newFollowers.length} new followers`,
              { autoClose: false }
            );
          }
          return prevOldIUResults;
        });
      } else {
        toast.update(toastId, {
          render: `⚠ Scan stopped early after checking ${checkedCount} accounts. Showing partial results.`,
          type: "warning",
          autoClose: 8000,
          progress: 1,
        });
      }
    } catch (error) {
      if (error === scanAccountChanged) {
        toast.update(toastId, {
          render:
            "⚠ Your Instagram account changed during the scan, so it was cancelled.",
          type: "warning",
          autoClose: 8000,
          progress: 0,
        });
        setState({ status: "initial" });
        return;
      }
      console.error("Scan failed unexpectedly:", error);
      toast.update(toastId, {
        render:
          "❌ Something went wrong while scanning. Please refresh the page and try again.",
        type: "error",
        autoClose: 8000,
        progress: 0,
      });
      setState({ status: "initial" });
    }
  };

  const handleUnfollow = async () => {
    if (state.status !== "scanning") return;

    const blockedUntil = getBlockedUntil();
    if (blockedUntil > Date.now()) {
      const waitSec = Math.ceil((blockedUntil - Date.now()) / 1000);
      toast.warning(
        `⏳ Instagram recently limited actions. Please wait ${waitSec}s before unfollowing.`
      );
      return;
    }

    const usersToUnfollow = [...state.selectedResults];

    if (usersToUnfollow.length === 0) return;

    const csrfToken = getCookie("csrftoken");
    if (csrfToken === null) {
      toast.error(
        "🙃 You don't appear to be logged in to Instagram. Please refresh or log in again."
      );
      return;
    }

    const alertMessage = `⚠ Going to unfollow ${usersToUnfollow.length} users, are you sure?`;
    if (!confirm(alertMessage)) return;

    setState((prevState) => {
      if (prevState.status !== "scanning") return prevState;
      const snapshot = [...prevState.results];
      setOldResults(snapshot);

      return {
        ...prevState,
        status: "unfollowing",
        percentage: 0,
        unfollowLog: [],
        filters: undefined,
      };
    });

    let counter = 0;
    let failedCount = 0;
    let abortedByBlock = false;
    const confirmedUnfollowed: Node[] = [];

    for (const user of usersToUnfollow) {
      counter += 1;
      const percentage = Math.round((counter / usersToUnfollow.length) * 100);
      try {
        const result = await unfollowUser(user, csrfToken);
        const success = result.outcome === "unfollowed";
        if (success) {
          confirmedUnfollowed.push(user);
        } else {
          failedCount++;
          console.warn(
            `Unfollow for ${user.username} not confirmed: ${result.detail}`
          );
        }
        setState((prevState) => {
          if (prevState.status !== "unfollowing") return prevState;

          return {
            ...prevState,
            percentage,
            unfollowLog: [
              ...prevState.unfollowLog,
              {
                user,
                unfollowedSuccessfully: success,
              },
            ],
          };
        });

        if (result.outcome === "blocked") {
          abortedByBlock = true;
          setBlockedUntil(Date.now() + BLOCKED_COOLDOWN_MS);
          toast.error(
            "🚫 Instagram temporarily limited unfollowing. Stopped now to keep your account safe—try again later."
          );
          break;
        }
      } catch (e) {
        failedCount++;
        console.error(e);
        setState((prevState) => {
          if (prevState.status !== "unfollowing") {
            return prevState;
          }
          return {
            ...prevState,
            percentage,
            unfollowLog: [
              ...prevState.unfollowLog,
              {
                user,
                unfollowedSuccessfully: false,
              },
            ],
          };
        });
      }
      // If unfollowing the last user in the list, no reason to wait.
      if (user === usersToUnfollow[usersToUnfollow.length - 1]) break;

      await sleep(Math.floor(Math.random() * (6000 - 4000)) + 4000);

      if (counter % 5 === 0) {
        toast.info(
          "😴 Pausing 30 seconds to stay under Instagram's limits...",
          {
            autoClose: 30_000,
          }
        );
        await sleep(30_000);
      }
    }

    if (confirmedUnfollowed.length > 0) {
      setUnfollowedUsers((prev) =>
        [...prev, ...confirmedUnfollowed].filter(
          (u, index, self) => index === self.findIndex((t) => t.id === u.id)
        )
      );
    }

    if (!abortedByBlock) {
      if (failedCount === 0) {
        toast.success(
          `✅ Unfollowed all ${confirmedUnfollowed.length} selected users.`
        );
      } else {
        toast.warning(
          `⚠ Unfollowed ${confirmedUnfollowed.length} user(s), but ${failedCount} couldn't be unfollowed. See the lists below.`
        );
      }
    }
  };

  const failedUnfollowed = state.unfollowLog
    ?.filter((log) => !log.unfollowedSuccessfully)
    .map(({ user }) => <li key={user.username}>{user.username}</li>);

  const successfullyUnfollowed = state.unfollowLog
    ?.filter((log) => log.unfollowedSuccessfully)
    .map(({ user }) => <li key={user.username}>{user.username}</li>);

  const showedResults = state.results?.filter((result) => {
    if (state.searchTerm) {
      return result.username.toLowerCase().includes(state.searchTerm);
    }

    if (state.filters) {
      if (state.filters.length === 0) return true;
      const showPrivate = state.filters.includes("private");
      const showVerified = state.filters.includes("verified");
      const showFollowers = state.filters.includes("followers");
      const showNonFollowers = state.filters.includes("nonFollowers");
      const showNewNonFollowers = state.filters.includes("newNonFollowers");

      if (showPrivate && result.is_private) return true;
      if (showVerified && result.is_verified) return true;
      if (showFollowers && result.follows_viewer) return true;
      if (showNonFollowers && !result.follows_viewer) return true;
      if (
        showNewNonFollowers &&
        oldResults &&
        isNewUnfollower(oldResults, result)
      )
        return true;
    }

    return false;
  });

  const handleSelectAll = () => {
    setState((prevState) => {
      if (prevState.status !== "scanning" || !showedResults) return prevState;

      if (prevState.selectedResults.length === showedResults.length) {
        return {
          ...prevState,
          selectedResults: [],
        };
      }

      return {
        ...prevState,
        selectedResults: showedResults,
      };
    });
  };

  const handleSearchTerm = (e: ChangeEvent<HTMLInputElement>) => {
    const searchTerm = (e.target as HTMLInputElement).value.toLowerCase();
    setState((prevState) => {
      if (prevState.status !== "scanning") return prevState;

      return {
        ...prevState,
        searchTerm,
      };
    });
  };

  return (
    <>
      {state.status === "initial" && (
        <section className="container">
          <button className="scan-btn" onClick={handleScan}>
            SCAN
          </button>
        </section>
      )}

      {state.status === "scanning" && (
        <section className="scanning-container">
          <h1>
            Instagram Unfollowers <small>by AgusMoles</small>
          </h1>

          <article className="info-container">
            <div className="filters">
              {FILTERS.map((filter) => (
                <label key={filter}>
                  {FILTERS_NAMES[filter]}

                  <input
                    type="checkbox"
                    checked={state.filters.includes(filter)}
                    onChange={() => {
                      setState((prevState) => {
                        if (prevState.status !== "scanning") return prevState;

                        if (prevState.filters.includes(filter)) {
                          return {
                            ...prevState,
                            filters: prevState.filters.filter(
                              (f) => f !== filter
                            ),
                          };
                        }

                        return {
                          ...prevState,
                          filters: [...prevState.filters, filter],
                        };
                      });
                    }}
                  />
                </label>
              ))}
            </div>

            <div>
              Showing {showedResults?.length} of {state.results.length} users
            </div>

            <input
              type="text"
              placeholder="Search..."
              onChange={handleSearchTerm}
            />

            <button className="select-all-btn" onClick={handleSelectAll}>
              {state.selectedResults.length === showedResults?.length
                ? "Unselect All"
                : "Select All"}
            </button>

            <button className="unfollow-btn" onClick={handleUnfollow}>
              Unfollow {state.selectedResults.length} users
            </button>

            <section>
              Previous unfollowed users:
              <ul>
                {unfollowedUsers?.map((user) => (
                  <li key={`unfollowed-${user.id}`}>{user.username}</li>
                ))}
              </ul>
            </section>
          </article>

          <article className="users-container">
            {showedResults?.map((result, index) => {
              const isUserSelected = state.selectedResults.some(
                (u) => u.username === result.username
              );

              return (
                <button
                  key={result.username}
                  className={`user-container ${
                    isUserSelected ? "selected" : ""
                  }`}
                  style={{ animationDelay: index * 0.1 + "s" }}
                  onClick={() => {
                    setState((prevState) => {
                      if (prevState.status !== "scanning") return prevState;

                      if (isUserSelected) {
                        return {
                          ...prevState,
                          selectedResults: prevState.selectedResults.filter(
                            (u) => u.username !== result.username
                          ),
                        };
                      }

                      return {
                        ...prevState,
                        selectedResults: [...prevState.selectedResults, result],
                      };
                    });
                  }}
                >
                  <div className="profile-pic">
                    <img src={result.profile_pic_url} alt={result.username} />
                  </div>
                  <div>{result.username}</div>
                </button>
              );
            })}
          </article>
        </section>
      )}

      {state.status === "unfollowing" && (
        <section className="unfollowing-container">
          <h1>
            Instagram Unfollowers <small>by AgusMoles</small>
          </h1>

          <article className="description">
            <h3>Thank you so much for using the app!</h3>

            {successfullyUnfollowed?.length !== 0 && (
              <p>
                <strong>✔ Unfollowed users:</strong>{" "}
                <ul>{successfullyUnfollowed}</ul>
              </p>
            )}

            {failedUnfollowed?.length !== 0 && (
              <p>
                <strong>❌ Failed to unfollow:</strong>{" "}
                <ul>{failedUnfollowed}</ul>
              </p>
            )}
          </article>
        </section>
      )}
      <ToastContainer />
    </>
  );
}

if (location.hostname !== INSTAGRAM_HOSTNAME) {
  alert("Can be used only on Instagram routes");
} else {
  document.title = "Instagram Unfollowers by Agus Moles";
  document.body.replaceChildren();
  render(<App />, document.body);
}
