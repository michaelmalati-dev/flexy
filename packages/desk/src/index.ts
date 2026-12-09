export { DeskAuth, DeskAuthError } from "./auth";
export type { AuthErrorCode, DeskUser, DeskUserRow, NewDeskUser, SecurityPolicy, Session } from "./auth";
export { hashPassword, verifyPassword } from "./password";
export { CLIENT_ROLES, STAFF_ROLES, actionsOf, can, canSeeParty, grantableRoles, roleMatrix, scopeOf } from "./permissions";
export type { Action, Actor, ClientRole, DeskRole, Scope, StaffRole } from "./permissions";
export { createApi } from "./api";
export type { ApiOptions, ApiRequest, ApiResponse } from "./api";
export { DeskCustomers } from "./customers";
export type { CustomerDetail, CustomerSummary } from "./customers";
