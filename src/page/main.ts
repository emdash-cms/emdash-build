import { startNotes } from "./notes.js";

/** The one argument of the function the Worker wraps this script in. */
declare const builderOrigin: string;

if (window.parent !== window) startNotes(builderOrigin);
