import { startPicks } from "./picks.js";

/** The one argument of the function the Worker wraps this script in. */
declare const builderOrigin: string;

if (window.parent !== window) startPicks(builderOrigin);
