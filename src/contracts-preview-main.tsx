// LOCAL SCREENSHOT HARNESS ONLY. Renders the Contracts desk inside the real
// AdminLayout shell WITHOUT the ProtectedRoute guard and without Supabase, so a
// headless browser can capture it with no login and no credential. The shipped
// route in src/App.tsx stays inside <ProtectedRoute requireAdmin>. Open as
// /contracts-preview.html?path=/admin/contracts/synthetic-0001?tab=finance
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@/components/ui/tooltip";
import AdminLayout from "./pages/admin/AdminLayout";
import { ContractsDetail, ContractsDirectory, ContractsInbox } from "./pages/admin/contracts";
import "./index.css";

const start = new URLSearchParams(window.location.search).get("path") ?? "/admin/contracts";

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={new QueryClient()}>
    <TooltipProvider>
      <MemoryRouter initialEntries={[start]}>
        <Routes>
          <Route path="/admin" element={<AdminLayout />}>
            <Route path="contracts" element={<ContractsInbox />} />
            <Route path="contracts/directory" element={<ContractsDirectory />} />
            <Route path="contracts/:opportunityId" element={<ContractsDetail />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </TooltipProvider>
  </QueryClientProvider>
);
