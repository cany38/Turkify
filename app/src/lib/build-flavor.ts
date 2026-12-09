/**
 * Whether this build ships the in-app updater.
 *
 * The Windows Beta is a side-by-side install with its own data folder, and its
 * release is signed with the same updater key as the stable build. A beta
 * build pointed at the stable feed would replace itself with the stable app.
 * Switching the feature off here - instead of relying on a missing server route
 * - means that build makes no request at all and never renders the card or the
 * notice.
 */
export const UPDATER_ENABLED = true;
