import { element } from "./dom";

/*
 * The conversation follows new output until the user scrolls up. "Jump to
 * latest" is visible exactly while it does not follow, so the button is the state.
 */

/** The last known position, which tells the user's upward scroll from our own scrolling. */
let previousTop = 0;

function setFollowing(following: boolean): void {
  element<HTMLButtonElement>("jump-to-latest").hidden = following;
}

function scrollTimeline(top: number, behavior: ScrollBehavior): void {
  const timeline = element<HTMLDivElement>("timeline");
  timeline.scrollTo({ top, behavior });
  // The user can scroll before this scroll's own event arrives.
  previousTop = timeline.scrollTop;
}

/** "instant" is for replaced or newly shown content, where an animation would start from an unrelated place. */
export function scrollTimelineToEnd(behavior: ScrollBehavior = "auto"): void {
  setFollowing(true);
  scrollTimeline(element<HTMLDivElement>("timeline").scrollHeight, behavior);
}

export function timelineFollows(): boolean {
  if (element<HTMLButtonElement>("jump-to-latest").hidden !== true) return false;
  const timeline = element<HTMLDivElement>("timeline");
  const top = timeline.scrollTop;
  if (top >= previousTop) return true;
  // Output can arrive after the user scrolled up and before the scroll event says so.
  // At the end, the position only moved because the content or the window changed its height.
  const following = timeline.scrollHeight - top - timeline.clientHeight <= 2;
  previousTop = top;
  if (!following) setFollowing(false);
  return following;
}

/** For output that arrives by itself: leaves the view alone while the user reads something earlier. */
export function followTimeline(behavior?: ScrollBehavior): void {
  if (timelineFollows()) scrollTimelineToEnd(behavior);
}

export function holdTimelineAt(top: number): void {
  setFollowing(false);
  scrollTimeline(top, "instant");
}

export function registerTimelineScroll(): void {
  const timeline = element<HTMLDivElement>("timeline");
  timeline.addEventListener("scroll", () => {
    const top = timeline.scrollTop;
    const remaining = timeline.scrollHeight - top - timeline.clientHeight;
    // Direction matters: the first small step upwards must win over output that is still streaming,
    // while a smooth scroll to the end passes many positions that are not the end yet.
    if (remaining <= 2 || (top > previousTop && remaining <= 32)) setFollowing(true);
    else if (top < previousTop) setFollowing(false);
    previousTop = top;
  }, { passive: true });
  // An approval, the queue or a longer message takes height from the conversation: keep its end in view.
  new ResizeObserver(() => followTimeline("instant")).observe(timeline);
  element("jump-to-latest").addEventListener("click", () => {
    scrollTimelineToEnd();
    element<HTMLTextAreaElement>("task-input").focus({ preventScroll: true });
  });
}
