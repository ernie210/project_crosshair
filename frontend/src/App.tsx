import { useEffect, useMemo, useRef, useState } from "react";
import { toPng } from "html-to-image";
import Plotly from "plotly.js-dist-min";
import PanelFrame from "./panels/PanelFrame";
import { plotNodes } from "./panels/PlotlyPanel";
import { onClientError, onSnapshotRequest, send, useWorkspace } from "./ws";
import { useChrome } from "./theme";
import type { Comment, View } from "./types";

type FreeRect = { x: number; y: number; width: number; height: number; z: number };
type FreeRects = Record<string, FreeRect>;
type ResizeCorner = "nw" | "ne" | "sw" | "se";

const FREE_MODE_KEY = "crosshair.free-layout.enabled";
const FREE_RECTS_KEY = "crosshair.free-layout.rects";
const MIN_PANEL_WIDTH = 240;
const MIN_PANEL_HEIGHT = 180;

function readStoredRects(): Record<string, FreeRects> {
  try {
    return JSON.parse(localStorage.getItem(FREE_RECTS_KEY) ?? "{}");
  } catch {
    return {};
  }
}

export default function App() {
  const { state, connected } = useWorkspace();
  const chrome = useChrome();
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [freeLayout, setFreeLayout] = useState(
    () => localStorage.getItem(FREE_MODE_KEY) === "true"
  );
  const [storedRects, setStoredRects] =
    useState<Record<string, FreeRects>>(readStoredRects);
  const gridRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let clear: number | undefined;
    return onClientError((text) => {
      setError(text);
      window.clearTimeout(clear);
      clear = window.setTimeout(() => setError(null), 8000);
    });
  }, []);

  const viewName = selected ?? state.active_view ?? state.views[0]?.name ?? null;
  const view: View | undefined = useMemo(
    () => state.views.find((candidate) => candidate.name === viewName),
    [state.views, viewName]
  );

  const commentsByPanel = useMemo(() => {
    const byPanel = new Map<string, Comment[]>();
    for (const comment of state.comments ?? []) {
      if (comment.resolved) continue;
      const list = byPanel.get(comment.panel_id);
      if (list) list.push(comment);
      else byPanel.set(comment.panel_id, [comment]);
    }
    return byPanel;
  }, [state.comments]);

  useEffect(
    () =>
      onSnapshotRequest(async (requestId, target) => {
        try {
          let png: string;
          if (target.panel_id) {
            const node = plotNodes.get(target.panel_id);
            if (node) {
              png = await Plotly.toImage(node, {
                format: "png",
                width: node.clientWidth || 900,
                height: node.clientHeight || 600,
                scale: 2,
              });
            } else {
              const element = document.querySelector<HTMLElement>(
                `[data-panel="${CSS.escape(target.panel_id)}"]`
              );
              if (!element) throw new Error(`panel ${target.panel_id} is not on screen`);
              png = await toPng(element, {
                pixelRatio: 2,
                backgroundColor: chrome.surface,
              });
            }
          } else {
            const element = document.getElementById("grid");
            if (!element) throw new Error("no view is rendered");
            png = await toPng(element, {
              pixelRatio: 2,
              backgroundColor: chrome.plane,
            });
          }
          send({
            type: "snapshot_result",
            request_id: requestId,
            png: png.split(",")[1],
          });
        } catch (caught: any) {
          send({
            type: "snapshot_result",
            request_id: requestId,
            error: String(caught?.message ?? caught),
          });
        }
      }),
    [chrome]
  );

  const selectView = (name: string) => {
    setSelected(name);
    send({ type: "set_active_view", view: name });
  };

  const placements = view?.placements ?? [];
  const viewRects = view ? storedRects[view.name] ?? {} : {};

  useEffect(() => {
    localStorage.setItem(FREE_MODE_KEY, String(freeLayout));
  }, [freeLayout]);

  useEffect(() => {
    localStorage.setItem(FREE_RECTS_KEY, JSON.stringify(storedRects));
  }, [storedRects]);

  useEffect(() => {
    if (!freeLayout || !view || !gridRef.current || placements.length === 0) return;
    const bounds = gridRef.current.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const minRow = Math.min(...placements.map((placement) => placement.row));
    const minCol = Math.min(...placements.map((placement) => placement.col));
    const gap = 10;
    const cellWidth =
      (bounds.width - gap * Math.max(0, view.cols - 1)) / view.cols;
    const cellHeight =
      (bounds.height - gap * Math.max(0, view.rows - 1)) / view.rows;
    setStoredRects((all) => {
      const current = { ...(all[view.name] ?? {}) };
      let changed = false;
      placements.forEach((placement, index) => {
        if (current[placement.panel_id]) return;
        const col = placement.col - minCol;
        const row = placement.row - minRow;
        current[placement.panel_id] = {
          x: col * (cellWidth + gap),
          y: row * (cellHeight + gap),
          width: Math.max(
            MIN_PANEL_WIDTH,
            placement.col_span * cellWidth + (placement.col_span - 1) * gap
          ),
          height: Math.max(
            MIN_PANEL_HEIGHT,
            placement.row_span * cellHeight + (placement.row_span - 1) * gap
          ),
          z: index + 1,
        };
        changed = true;
      });
      return changed ? { ...all, [view.name]: current } : all;
    });
  }, [freeLayout, placements, view]);

  const updateRect = (panelId: string, rect: FreeRect) => {
    if (!view) return;
    setStoredRects((all) => ({
      ...all,
      [view.name]: { ...(all[view.name] ?? {}), [panelId]: rect },
    }));
  };

  const bringToFront = (panelId: string) => {
    if (!view) return;
    setStoredRects((all) => {
      const current = { ...(all[view.name] ?? {}) };
      const rect = current[panelId];
      if (!rect) return all;
      const z = Math.max(0, ...Object.values(current).map((item) => item.z)) + 1;
      current[panelId] = { ...rect, z };
      return { ...all, [view.name]: current };
    });
  };

  const startMove = (event: React.PointerEvent, panelId: string) => {
    if (!freeLayout || !view || !gridRef.current) return;
    const target = event.target as HTMLElement;
    if (!target.closest(".panel-head") || target.closest("button")) return;
    const rect = viewRects[panelId];
    if (!rect) return;
    event.preventDefault();
    bringToFront(panelId);
    const startX = event.clientX;
    const startY = event.clientY;
    const bounds = gridRef.current.getBoundingClientRect();
    const move = (pointer: PointerEvent) => {
      updateRect(panelId, {
        ...rect,
        x: Math.max(
          0,
          Math.min(bounds.width - rect.width, rect.x + pointer.clientX - startX)
        ),
        y: Math.max(
          0,
          Math.min(bounds.height - rect.height, rect.y + pointer.clientY - startY)
        ),
      });
    };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop, { once: true });
  };

  const startResize = (
    event: React.PointerEvent,
    panelId: string,
    corner: ResizeCorner
  ) => {
    if (!view || !gridRef.current) return;
    const rect = viewRects[panelId];
    if (!rect) return;
    event.preventDefault();
    event.stopPropagation();
    bringToFront(panelId);
    const startX = event.clientX;
    const startY = event.clientY;
    const bounds = gridRef.current.getBoundingClientRect();
    const resize = (pointer: PointerEvent) => {
      const dx = pointer.clientX - startX;
      const dy = pointer.clientY - startY;
      let { x, y, width, height } = rect;
      if (corner.includes("e")) {
        width = Math.max(
          MIN_PANEL_WIDTH,
          Math.min(bounds.width - x, rect.width + dx)
        );
      }
      if (corner.includes("s")) {
        height = Math.max(
          MIN_PANEL_HEIGHT,
          Math.min(bounds.height - y, rect.height + dy)
        );
      }
      if (corner.includes("w")) {
        const nextX = Math.max(
          0,
          Math.min(rect.x + rect.width - MIN_PANEL_WIDTH, rect.x + dx)
        );
        width = rect.width + rect.x - nextX;
        x = nextX;
      }
      if (corner.includes("n")) {
        const nextY = Math.max(
          0,
          Math.min(rect.y + rect.height - MIN_PANEL_HEIGHT, rect.y + dy)
        );
        height = rect.height + rect.y - nextY;
        y = nextY;
      }
      updateRect(panelId, { x, y, width, height, z: rect.z });
    };
    const stop = () => {
      window.removeEventListener("pointermove", resize);
      window.removeEventListener("pointerup", stop);
    };
    window.addEventListener("pointermove", resize);
    window.addEventListener("pointerup", stop, { once: true });
  };

  const resetFreeLayout = () => {
    if (!view) return;
    setStoredRects((all) => {
      const next = { ...all };
      delete next[view.name];
      return next;
    });
    setFreeLayout(false);
    window.setTimeout(() => setFreeLayout(true), 0);
  };

  return (
    <div className="app">
      <header className="topbar">
        <span className="brand">Crosshair</span>
        <nav className="tabs">
          {state.views.map((candidate) => (
            <button
              key={candidate.name}
              className={candidate.name === viewName ? "tab active" : "tab"}
              onClick={() => selectView(candidate.name)}
            >
              {candidate.name}
            </button>
          ))}
        </nav>
        <span className={connected ? "status ok" : "status down"}>
          {connected ? "connected" : "reconnecting…"}
        </span>
        <button
          className={freeLayout ? "layout-button active" : "layout-button"}
          onClick={() => setFreeLayout((enabled) => !enabled)}
          title="Drag panel title bars and resize panels from any corner"
        >
          free layout
        </button>
        {freeLayout && (
          <button
            className="layout-button"
            onClick={resetFreeLayout}
            title="Restore the agent-provided grid positions"
          >
            reset
          </button>
        )}
      </header>

      <main className="main">
        {view ? (
          <div
            id="grid"
            ref={gridRef}
            className={freeLayout ? "grid free-layout" : "grid"}
            style={
              freeLayout
                ? {}
                : {
                    gridTemplateColumns: `repeat(${view.cols}, minmax(0, 1fr))`,
                    gridTemplateRows: `repeat(${view.rows}, minmax(0, 1fr))`,
                  }
            }
          >
            {placements.map((placement) => {
              const panel = state.panels[placement.panel_id];
              if (!panel) return null;
              const freeRect = viewRects[placement.panel_id];
              return (
                <div
                  key={placement.panel_id}
                  data-panel={placement.panel_id}
                  className={freeLayout ? "cell floating" : "cell"}
                  onPointerDown={(event) => startMove(event, placement.panel_id)}
                  style={
                    freeLayout && freeRect
                      ? {
                          left: freeRect.x,
                          top: freeRect.y,
                          width: freeRect.width,
                          height: freeRect.height,
                          zIndex: freeRect.z,
                        }
                      : {
                          gridRow: `${placement.row} / span ${placement.row_span}`,
                          gridColumn: `${placement.col} / span ${placement.col_span}`,
                        }
                  }
                >
                  <PanelFrame
                    panel={panel}
                    comments={commentsByPanel.get(placement.panel_id) ?? []}
                  />
                  {freeLayout &&
                    (["nw", "ne", "sw", "se"] as ResizeCorner[]).map((corner) => (
                      <span
                        key={corner}
                        className={`resize-handle ${corner}`}
                        onPointerDown={(event) =>
                          startResize(event, placement.panel_id, corner)
                        }
                        aria-label={`Resize ${panel.title || panel.id} from ${corner} corner`}
                      />
                    ))}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="empty">
            <p>No views yet.</p>
            <p className="hint">
              Waiting for an agent to call <code>create_view</code>.
            </p>
          </div>
        )}
      </main>

      {error && (
        <div className="toast" role="alert" onClick={() => setError(null)}>
          {error}
        </div>
      )}
    </div>
  );
}
