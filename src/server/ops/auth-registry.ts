/**
 * Ops of the auth lane: sessions, passwords, the user's own profile, team members, business
 * profile and settings. Spread into the registry in ./index.ts.
 */
import * as auth from "./auth";
import * as business from "./business";
import * as push from "./push";
import * as settings from "./settings";
import * as team from "./team";

export const authOps = {
  "auth.session": auth.session,
  "auth.login": auth.login,
  "auth.logout": auth.logout,
  "auth.forgotPassword": auth.forgotPassword,
  "auth.checkResetToken": auth.checkResetToken,
  "auth.resetPassword": auth.resetPassword,
  "auth.changePassword": auth.changePassword,
  "auth.updateProfile": auth.updateProfile,
  "auth.adminSetPassword": auth.adminSetPassword,
  "auth.tokens.list": auth.listTokens,
  "auth.tokens.create": auth.createToken,
  "auth.tokens.revoke": auth.revokeToken,
  "auth.push.status": push.status,
  "auth.push.subscribe": push.subscribe,
  "auth.push.unsubscribe": push.unsubscribe,
  "auth.push.test": push.test,
  "business.updateProfile": business.updateProfile,
  "business.list": business.listBusinesses,
  "settings.getAll": settings.getAll,
  "settings.getSection": settings.getSection,
  "settings.updateSection": settings.updateSection,
  "team.roles": team.roles,
  "team.list": team.list,
  "team.get": team.get,
  "team.create": team.create,
  "team.invite": team.invite,
  "team.sendPasswordReset": team.sendPasswordReset,
  "team.update": team.update,
  "team.updatePermissions": team.updatePermissions,
  "team.remove": team.remove,
};
