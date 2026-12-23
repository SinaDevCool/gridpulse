import { useEffect, useState } from "react";
import { Map, SlidersHorizontal } from "lucide-react";
import { AppShell } from "@/components/product/AppShell";
import { FinderSidebar } from "./FinderSidebar";
import { FinderStage } from "./FinderStage";
import type { FinderControllerContract } from "./controller-contract";
export function FinderScreen({ model }: { model: FinderControllerContract }) {
  const { sidebarOpen, setSidebarOpen, activeCoverage, activeProperty, project } = model;
  // Render map-first CSS before hydration, then use the existing rail state.
  // Desktop retains its existing default open rail. Crossing the mobile
  // breakpoint restores the normal desktop layout rather than a hidden rail.
  const [mobileReady, setMobileReady] = useState(false);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 760px)");
    if (query.matches) setSidebarOpen(false);
    setMobileReady(true);
    function onWidthChange() {
      setSidebarOpen(!query.matches);
    }
    query.addEventListener("change", onWidthChange);
    return () => query.removeEventListener("change", onWidthChange);
  }, [setSidebarOpen]);
  const mobileFiltersOpen = mobileReady && sidebarOpen;
  function selectMobileView(filters: boolean) {
    setSidebarOpen(filters);
    window.requestAnimationFrame(() => {
      document.getElementById("finder-mobile-heading")?.scrollIntoView({ block: "start" });
    });
    window.setTimeout(() => window.dispatchEvent(new Event("resize")), 200);
  }
  return (
    <AppShell>
      <main
        id="main-content"
        className={`power-finder-page ${sidebarOpen ? "" : "is-sidebar-collapsed"} ${mobileReady ? "finder-mobile-ready" : ""}`}
      >
        <header id="finder-mobile-heading" className="finder-mobile-heading">
          <div>
            <p className="context-label">Power Finder · Public-source screen</p>
            <h1>
              {activeProperty ? project.name : `${activeCoverage.regionName} connection context`}
            </h1>
            <p>Screening context, not a connection offer.</p>
          </div>
          <div className="finder-mobile-switch" role="group" aria-label="Mobile Finder view">
            <button
              type="button"
              id="finder-mobile-map-button"
              disabled={!mobileReady}
              aria-pressed={!mobileFiltersOpen}
              aria-controls="finder-map-stage"
              onClick={() => selectMobileView(false)}
            >
              <Map aria-hidden="true" size={18} /> Map
            </button>
            <button
              type="button"
              disabled={!mobileReady}
              aria-pressed={mobileFiltersOpen}
              aria-controls="finder-controls"
              onClick={() => selectMobileView(true)}
            >
              <SlidersHorizontal aria-hidden="true" size={18} /> Filters &amp; sites
            </button>
          </div>
        </header>
        <FinderSidebar model={model} />
        {mobileFiltersOpen && (
          <button
            className="finder-mobile-map-return"
            type="button"
            aria-controls="finder-map-stage"
            onClick={() => {
              selectMobileView(false);
              window.requestAnimationFrame(() =>
                document.getElementById("finder-mobile-map-button")?.focus({ preventScroll: true }),
              );
            }}
          >
            <Map aria-hidden="true" size={18} /> Return to map
          </button>
        )}

        <FinderStage model={model} />
      </main>
    </AppShell>
  );
}
