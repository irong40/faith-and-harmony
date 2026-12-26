import { lazy, Suspense } from "react";
import { Toaster } from "@/components/ui/toaster";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import { AuthProvider } from "@/contexts/AuthContext";
import { useAuth } from "@/contexts/AuthContext";
import ProtectedRoute from "@/components/ProtectedRoute";
import ErrorBoundary from "@/components/ErrorBoundary";
import { Loader2 } from "lucide-react";
import { adminRedirectRoutes } from "@/routes/adminRedirects";

// Eager — auth + landing
import Auth from "./pages/Auth";
import NotFound from "./pages/NotFound";
import LandingPage from "./pages/LandingPage";

// Lazy — tokenized client routes (no auth required)
const LiveProjects = lazy(() => import('./pages/Projects'));
const CustomerProposal = lazy(() => import("./pages/CustomerProposal"));
const CustomerInvoice = lazy(() => import("./pages/CustomerInvoice"));
const DroneUpload = lazy(() => import("./pages/DroneUpload"));
const ClientJobPortal = lazy(() => import("./pages/ClientJobPortal"));
const QuoteAcceptancePage = lazy(() => import("./pages/QuoteAcceptancePage"));
const RequestQuote = lazy(() => import("./pages/RequestQuote"));
const Privacy = lazy(() => import("./pages/Privacy"));
const Terms = lazy(() => import("./pages/Terms"));

// Lazy — admin shell + pages
const AdminLayout = lazy(() => import("./pages/admin/AdminLayout"));
const Dashboard = lazy(() => import("./pages/admin/Dashboard"));
const Office = lazy(() => import("./pages/admin/Office"));
const ContractsInbox = lazy(() => import("./pages/fh/contracts").then((m) => ({ default: m.ContractsInbox })));
const ContractsDirectory = lazy(() => import("./pages/fh/contracts").then((m) => ({ default: m.ContractsDirectory })));
const ContractsDetail = lazy(() => import("./pages/fh/contracts").then((m) => ({ default: m.ContractsDetail })));
const AllOpenBids = lazy(() => import("./pages/fh/contracts").then((m) => ({ default: m.AllOpenBids })));
const ContractsBoard = lazy(() => import("./pages/fh/contracts").then((m) => ({ default: m.ContractsBoard })));
const ContractsCalendar = lazy(() => import("./pages/fh/contracts").then((m) => ({ default: m.ContractsCalendar })));
const CorrespondenceIndex = lazy(() => import("./pages/fh/contracts").then((m) => ({ default: m.CorrespondenceIndex })));
const PastWork = lazy(() => import("./pages/fh/contracts").then((m) => ({ default: m.PastWork })));
const FHLayout = lazy(() => import("./pages/fh/FHLayout"));
const ServiceRequests = lazy(() => import("./pages/admin/ServiceRequests"));
const DroneJobs = lazy(() => import("./pages/admin/DroneJobs"));
const DroneJobDetail = lazy(() => import("./pages/admin/DroneJobDetail"));
const Documents = lazy(() => import("./pages/admin/Documents"));
const IntegrationsSettings = lazy(() => import("./pages/admin/IntegrationsSettings"));
const PilotManagement = lazy(() => import("./pages/admin/PilotManagement"));
const SentinelPricing = lazy(() => import("./pages/admin/SentinelPricing"));
const Clients = lazy(() => import("./pages/admin/Clients"));
const JobIntake = lazy(() => import("./pages/admin/JobIntake"));
const ProcessingTemplates = lazy(() => import("./pages/admin/ProcessingTemplates"));
const DeliveryReview = lazy(() => import("./pages/admin/DeliveryReview"));
const Pipeline = lazy(() => import("./pages/admin/Pipeline"));
const CalendarOps = lazy(() => import("./pages/admin/CalendarOps"));
const AdminLeads = lazy(() => import("./pages/admin/Leads"));
const Accessories = lazy(() => import("./pages/admin/Accessories"));
const Reports = lazy(() => import("./pages/admin/Reports"));
const OfficeReports = lazy(() => import("./pages/admin/OfficeReports"));
const ReportBuilder = lazy(() => import("./pages/admin/ReportBuilder"));

// Lazy — pilot pages
const PilotDashboard = lazy(() => import("./pages/pilot/PilotDashboard"));
const PilotMissionDetail = lazy(() => import("./pages/pilot/PilotMissionDetail"));
const PilotMap = lazy(() => import("./pages/pilot/PilotMap"));
const PilotRouteOptimizer = lazy(() => import("./pages/pilot/PilotRouteOptimizer"));
const PortfolioFlights = lazy(() => import("./pages/pilot/PortfolioFlights"));
const FleetOverview = lazy(() => import("./components/pilot/FleetOverview"));
const MaintenanceHistory = lazy(() => import("./components/pilot/MaintenanceHistory"));
const AircraftMaintenanceHistory = lazy(() => import("./components/pilot/AircraftMaintenanceHistory"));
const AircraftMaintenanceRecordPrint = lazy(() => import("./components/pilot/AircraftMaintenanceRecordPrint"));
const MaintenanceQuarterly = lazy(() => import("./components/pilot/MaintenanceQuarterly"));

import DefaultHelmet from "./components/seo/DefaultHelmet";
import PWAUpdatePrompt from "./components/pwa/PWAUpdatePrompt";
import PWAInstallPrompt from "./components/pwa/PWAInstallPrompt";
import GoogleMapsProvider from "./components/map/GoogleMapsProvider";

const PageSpinner = () => (
  <div className="flex items-center justify-center min-h-[60vh]">
    <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
  </div>
);

const isTrestleDomain = () => window.location.hostname.includes('trestle');

// Role-based redirect — logged-in users go to dashboard, guests see landing page
function RootRedirect() {
  const { user, isAdmin, isPilot, loading } = useAuth();
  if (loading) return <PageSpinner />;
  if (!user) {
    if (isTrestleDomain()) return <Navigate to="/auth" replace />;
    return <LandingPage />;
  }
  // An admin on the Faith and Harmony domain starts at the Office (what needs a
  // decision today). On the Trestle domain the landing stays Mission Control:
  // Trestle is the field tool and is kept narrow on purpose.
  if (isAdmin) return <Navigate to={isTrestleDomain() ? "/admin" : "/admin/office"} replace />;
  if (isPilot) return <Navigate to="/pilot" replace />;
  // User is authenticated but has no admin/pilot role — show landing page on F&H domain,
  // or redirect to auth on Trestle domain (auth page will show "no role" state)
  if (isTrestleDomain()) return <Navigate to="/auth" replace />;
  return <LandingPage />;
}

// Helper: wrap pilot route in ErrorBoundary + ProtectedRoute
function PilotRoute({ children }: { children: React.ReactNode }) {
  return (
    <ErrorBoundary>
      <ProtectedRoute requirePilot>{children}</ProtectedRoute>
    </ErrorBoundary>
  );
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Was bare: staleTime 0 + refetch-on-focus meant every tab return and
      // every remount refired every query, which is most of the perceived
      // flicker across the admin portal.
      staleTime: 30_000,
      refetchOnWindowFocus: false,
    },
  },
});

const App = () => (
  <QueryClientProvider client={queryClient}>
    <AuthProvider>
      <GoogleMapsProvider>
      <TooltipProvider>
        <Toaster />
        <Sonner />
        <PWAUpdatePrompt />
        <PWAInstallPrompt />
        <BrowserRouter>
          <DefaultHelmet />
          <Suspense fallback={<PageSpinner />}>
            <Routes>
              {/* Root — role-based redirect */}
              <Route path="/" element={<RootRedirect />} />
              <Route path="/auth" element={<Auth />} />
              <Route path="/projects" element={<LiveProjects />} />
              <Route path="/quote" element={<ErrorBoundary><RequestQuote /></ErrorBoundary>} />
              <Route path="/privacy" element={<ErrorBoundary><Privacy /></ErrorBoundary>} />
              <Route path="/terms" element={<ErrorBoundary><Terms /></ErrorBoundary>} />

              {/* Tokenized client routes — no auth required */}
              <Route path="/proposal/:token" element={<ErrorBoundary><CustomerProposal /></ErrorBoundary>} />
              <Route path="/invoice/:token" element={<ErrorBoundary><CustomerInvoice /></ErrorBoundary>} />
              <Route path="/drone-upload/:token" element={<ErrorBoundary><DroneUpload /></ErrorBoundary>} />
              <Route path="/my-jobs/:token" element={<ErrorBoundary><ClientJobPortal /></ErrorBoundary>} />
              <Route path="/quote/:token" element={<ErrorBoundary><QuoteAcceptancePage /></ErrorBoundary>} />

              {/* Faith and Harmony LLC area — its own shell and menu, separate from
                  the Sentinel admin. Contracts desk PREVIEW (synthetic data,
                  actions disabled). Admin login required, like /admin. */}
              <Route
                path="/fh"
                element={
                  <ProtectedRoute requireAdmin>
                    <FHLayout />
                  </ProtectedRoute>
                }
              >
                <Route index element={<Navigate to="/fh/contracts" replace />} />
                <Route path="contracts" element={<ContractsInbox />} />
                <Route path="contracts/bids" element={<AllOpenBids />} />
                <Route path="contracts/board" element={<ContractsBoard />} />
                <Route path="contracts/calendar" element={<ContractsCalendar />} />
                <Route path="contracts/correspondence" element={<CorrespondenceIndex />} />
                <Route path="contracts/directory" element={<ContractsDirectory />} />
                <Route path="contracts/search" element={<PastWork />} />
                <Route path="contracts/:opportunityId" element={<ContractsDetail />} />
              </Route>

              {/* Admin routes — nested under the persistent AdminLayout shell.
                  Every path below is byte-identical to the previous flat routes. */}
              <Route
                path="/admin"
                element={
                  <ProtectedRoute requireAdmin>
                    <AdminLayout />
                  </ProtectedRoute>
                }
              >
                {/* Dashboard IS /admin. The old /admin/dashboard is a stored
                    URL, so it redirects here rather than the other way round. */}
                <Route index element={<Dashboard />} />

                {/* Office — the agent office: decisions, the team, the board.
                    Admin only, like everything under this shell. */}
                <Route path="office" element={<Office />} />


                {/* Pipeline — inbound demand */}
                <Route path="pipeline" element={<Pipeline />} />
                <Route path="pipeline/leads" element={<AdminLeads />} />
                <Route path="service-requests" element={<ServiceRequests />} />

                {/* Missions — was drone-jobs */}
                <Route path="missions" element={<DroneJobs />} />
                <Route path="missions/new" element={<JobIntake />} />
                <Route path="missions/:id" element={<DroneJobDetail />} />
                <Route path="missions/:id/delivery" element={<DeliveryReview />} />
                <Route path="calendar" element={<CalendarOps />} />
                <Route path="pilots" element={<PilotManagement />} />

                {/* Clients */}
                <Route path="clients" element={<Clients />} />

                {/* Reports */}
                <Route path="documents" element={<Documents />} />
                <Route path="reports" element={<Reports />} />
                {/* What the agent office files for Adam: staff meeting minutes. Read only. */}
                <Route path="reports/office" element={<OfficeReports />} />
                <Route path="reports/new" element={<ReportBuilder />} />
                <Route path="reports/:id/edit" element={<ReportBuilder />} />

                {/* Settings — REAL nested routes, not a drawer.
                    Google's OAuth consent screen redirects the whole browser
                    to /admin/settings?code=..., so the index has to render
                    IntegrationsSettings directly: an index <Navigate> would
                    strip ?code= before the exchange handler ever runs. */}
                <Route path="settings">
                  <Route index element={<IntegrationsSettings />} />
                  <Route path="templates" element={<ProcessingTemplates />} />
                  <Route path="pricing" element={<SentinelPricing />} />
                  <Route path="accessories" element={<Accessories />} />
                  {/* Fleet + its maintenance log both live inside the admin
                      shell. Before this, Fleet's History button jumped to
                      /pilot/fleet/maintenance, whose only Back link goes to
                      /pilot/fleet — a one-way exit out of the admin portal. */}
                  <Route path="fleet" element={<FleetOverview />} />
                  <Route path="fleet/maintenance" element={<MaintenanceHistory />} />
                  <Route path="fleet/maintenance/quarterly" element={<MaintenanceQuarterly />} />
                  <Route path="fleet/aircraft/:aircraftId/maintenance" element={<AircraftMaintenanceHistory />} />
                  <Route path="fleet/aircraft/:aircraftId/maintenance/print" element={<AircraftMaintenanceRecordPrint />} />
                </Route>
              </Route>

              {/* Retired admin paths. These are permanent: notifications.link
                  holds stored rows pointing at old URLs, so these must keep
                  resolving (with search + hash intact) indefinitely. */}
              {/* Embedded as a bare array, NOT wrapped in a fragment:
                  createRoutesFromChildren walks React.Children, which flattens
                  arrays into individual <Route> elements. */}
              {adminRedirectRoutes()}

              {/* Pilot portal routes */}
              <Route path="/pilot" element={<PilotRoute><PilotDashboard /></PilotRoute>} />
              <Route path="/pilot/mission/:id" element={<PilotRoute><PilotMissionDetail /></PilotRoute>} />
              <Route path="/pilot/map" element={<PilotRoute><PilotMap /></PilotRoute>} />
              <Route path="/pilot/route" element={<PilotRoute><PilotRouteOptimizer /></PilotRoute>} />
              <Route path="/pilot/portfolio" element={<PilotRoute><PortfolioFlights /></PilotRoute>} />
              <Route path="/pilot/fleet" element={<PilotRoute><FleetOverview /></PilotRoute>} />
              <Route path="/pilot/fleet/maintenance" element={<PilotRoute><MaintenanceHistory /></PilotRoute>} />

              {/* ADD ALL CUSTOM ROUTES ABOVE THE CATCH-ALL "*" ROUTE */}
              <Route path="*" element={<NotFound />} />
            </Routes>
          </Suspense>
        </BrowserRouter>
      </TooltipProvider>
      </GoogleMapsProvider>
    </AuthProvider>
  </QueryClientProvider>
);

export default App;
