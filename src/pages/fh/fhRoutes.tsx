import { lazy } from "react";
import { Navigate, Route } from "react-router-dom";
import { FH_BASE, FH_UNRELEASED_PATHS } from "./fhMenu";

const ContractsInbox = lazy(() => import("./contracts").then((m) => ({ default: m.ContractsInbox })));
const AllOpenBids = lazy(() => import("./contracts").then((m) => ({ default: m.AllOpenBids })));

/**
 * The child routes of /fh in production release 1. App.tsx renders them under
 * the admin-guarded FHLayout, and FHLayout.spec.tsx renders the same function,
 * so the routing test sees exactly what production serves.
 *
 * Only the Inbox and All open bids are released. The synthetic screens (Board,
 * Calendar, Correspondence, Directory, search) and the opportunity detail page
 * (contracts/:opportunityId, which shows only fixture pursuits and the synthetic
 * awarded contract) go back to the Inbox.
 */
export function fhContractsRoutes() {
  return (
    <>
      <Route index element={<Navigate to={FH_BASE} replace />} />
      <Route path="contracts" element={<ContractsInbox />} />
      <Route path="contracts/bids" element={<AllOpenBids />} />
      {FH_UNRELEASED_PATHS.map((p) => (
        <Route key={p} path={`contracts/${p}`} element={<Navigate to={FH_BASE} replace />} />
      ))}
      <Route path="contracts/:opportunityId" element={<Navigate to={FH_BASE} replace />} />
    </>
  );
}
