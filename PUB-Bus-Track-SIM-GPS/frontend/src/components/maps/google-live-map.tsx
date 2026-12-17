
import {
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  Bus,
  LocateFixed,
  Minus,
  Plus,
} from "lucide-react";

import {
  trackingLive,
  db,
} from "@/integrations/backend/client";

import { realtimeSocket } from "@/lib/realtime";

// ========================================
// INTERFACES
// ========================================

interface Location {
  lat: number;
  lng: number;
}

interface BusMarker {
  id: string;
  busNumber: string;
  location: Location;
  occupancy?: "low" | "medium" | "high";
  status?: string;
  nextStop?: string | null;
  etaMinutes?: number | null;
  lastUpdated?: string | null;
}

interface RouteRow {
  id: string;
  name: string;
  color?: string;
  stops?: Array<{
    name: string;
    position?: Location;
    lat?: number;
    lng?: number;
  }>;
}

interface GoogleLiveMapProps {
  apiKey?: string;
  center?: Location;
  zoom?: number;
  buses?: BusMarker[];
  path?: Location[];
  showTraffic?: boolean;
}

// ========================================
// DEFAULT SETTINGS
// ========================================

const defaultCenter: Location = {
  lat: 24.9223067,
  lng: 89.3490259,
};

const TILE_SIZE = 256;
const DEFAULT_ZOOM = 12;

const COLORS = [
  "#1F72C8",
  "#E0A03A",
  "#2E8FDD",
  "#5B6FD6",
  "#3E8E5C",
];

// ========================================
// MAP CALCULATIONS
// ========================================

function worldPixel(position: Location, zoom: number) {
  const scale = TILE_SIZE * 2 ** zoom;

  const x =
    ((position.lng + 180) / 360) * scale;

  const sin = Math.sin(
    (position.lat * Math.PI) / 180
  );

  const y =
    (0.5 -
      Math.log((1 + sin) / (1 - sin)) /
        (4 * Math.PI)) *
    scale;

  return { x, y };
}

function screenPoint(
  position: Location,
  center: Location,
  zoom: number,
  width: number,
  height: number
) {
  const p = worldPixel(position, zoom);
  const c = worldPixel(center, zoom);

  return {
    x: width / 2 + p.x - c.x,
    y: height / 2 + p.y - c.y,
  };
}

function clampLat(lat: number) {
  return Math.max(-85, Math.min(85, lat));
}

// ========================================
// MAIN MAP COMPONENT
// ========================================

export function GoogleLiveMap({
  center = defaultCenter,
  zoom = DEFAULT_ZOOM,
  buses = [],
  path = [],
}: GoogleLiveMapProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);

  const didAutoCenterRef = useRef(false);

  const [size, setSize] = useState({
    width: 900,
    height: 500,
  });

  const [mapCenter, setMapCenter] =
    useState<Location>(center);

  const [level, setLevel] = useState(zoom);

  const [routes, setRoutes] = useState<RouteRow[]>([]);

  const [liveRows, setLiveRows] = useState<any[]>([]);

  const [selected, setSelected] =
    useState<BusMarker | null>(null);

  const [loading, setLoading] = useState(true);

  const [apiError, setApiError] = useState(false);

  // ========================================
  // UPDATE CENTER PROP
  // ========================================

  useEffect(() => {
    setMapCenter(center);
  }, [center.lat, center.lng]);

  // ========================================
  // MAP RESIZE
  // ========================================

  useEffect(() => {
    const node = hostRef.current;

    if (!node) return;

    const observer = new ResizeObserver(() => {
      setSize({
        width: node.clientWidth,
        height: node.clientHeight,
      });
    });

    observer.observe(node);

    setSize({
      width: node.clientWidth,
      height: node.clientHeight,
    });

    return () => observer.disconnect();
  }, []);

  // ========================================
  // LOAD LIVE GPS DATA
  // ========================================

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      try {
        const [routeResult, live] = await Promise.all([
          db.from("routes").select("*") as any,
          trackingLive(),
        ]);

        if (cancelled) return;

        const routeData = routeResult?.data;

        if (Array.isArray(routeData)) {
          setRoutes(routeData);
        }

        if (
          live?.res?.ok &&
          Array.isArray(live?.json?.data)
        ) {
          const rows = live.json.data;

          setLiveRows(rows);
          setApiError(false);

          // Find first bus with valid GPS coordinates
          const gpsBus = rows.find(
            (row: any) =>
              typeof row.current_lat === "number" &&
              typeof row.current_lng === "number" &&
              Number.isFinite(row.current_lat) &&
              Number.isFinite(row.current_lng)
          );

          // Automatically center map on first GPS location
          if (gpsBus && !didAutoCenterRef.current) {
            setMapCenter({
              lat: gpsBus.current_lat,
              lng: gpsBus.current_lng,
            });

            setLevel(15);

            didAutoCenterRef.current = true;
          }
        } else {
          setApiError(true);
        }
      } catch (error) {
        console.error("LIVE GPS LOAD ERROR:", error);

        if (!cancelled) {
          setApiError(true);
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    // Initial API request
    void load();

    // Socket connection
    const socket = realtimeSocket();

    const refresh = () => {
      void load();
    };

    socket?.on("bus:location", refresh);
    socket?.on("gps_update", refresh);
    socket?.on("trip_update", refresh);
    socket?.on("trip_update", refresh);
    socket?.on("data_changed", refresh);

    // Fallback API refresh every 15 seconds
    const timer = window.setInterval(() => {
      void load();
    }, 15000);

    return () => {
      cancelled = true;

      window.clearInterval(timer);

      socket?.off("bus:location", refresh);
      socket?.off("gps_update", refresh);
      socket?.off("trip_update", refresh);
      socket?.off("data_changed", refresh);
    };
  }, []);

  // ========================================
  // CONVERT API DATA TO BUS MARKERS
  // ========================================

  const liveBuses = useMemo<BusMarker[]>(() => {
    const apiBuses: BusMarker[] = liveRows
      .filter(
        (row) =>
          typeof row.current_lat === "number" &&
          typeof row.current_lng === "number" &&
          Number.isFinite(row.current_lat) &&
          Number.isFinite(row.current_lng) &&
          row.current_lat >= -90 &&
          row.current_lat <= 90 &&
          row.current_lng >= -180 &&
          row.current_lng <= 180
      )
      .map((row) => ({
        id: row.bus_id,
        busNumber: row.bus_number,

        location: {
          lat: clampLat(row.current_lat),
          lng: row.current_lng,
        },

        occupancy: row.occupancy,

        status: row.device_online
          ? "GPS Connected"
          : "GPS Disconnected",

        nextStop: row.nextStop || null,

        etaMinutes: row.etaMinutes ?? null,

        lastUpdated: row.last_gps_at || null,
      }));

    // If parent buses are not provided, use API buses
    if (!buses.length) {
      return apiBuses;
    }

    // Merge parent buses with latest GPS positions
    return buses.map((bus) => {
      const live = apiBuses.find(
        (candidate) => candidate.id === bus.id
      );

      return live || bus;
    });
  }, [buses, liveRows]);

  // ========================================
  // KEEP SELECTED BUS UPDATED
  // ========================================

  useEffect(() => {
    if (!selected) return;

    const updated = liveBuses.find(
      (bus) => bus.id === selected.id
    );

    if (updated) {
      setSelected(updated);
    }
  }, [liveBuses, selected?.id]);

  // ========================================
  // ROUTE PATHS
  // ========================================

  const routePaths = useMemo(() => {
    return routes.map((route, index) => ({
      ...route,

      color:
        route.color ||
        COLORS[index % COLORS.length],

      points: (route.stops || [])
        .map((stop) => {
          return (
            stop.position || {
              lat: Number(stop.lat),
              lng: Number(stop.lng),
            }
          );
        })
        .filter(
          (p) =>
            Number.isFinite(p.lat) &&
            Number.isFinite(p.lng)
        ),
    }));
  }, [routes]);

  // ========================================
  // MAP TILES
  // ========================================

  const tiles = useMemo(() => {
    const centerWorld = worldPixel(
      mapCenter,
      level
    );

    const minX =
      Math.floor(
        (centerWorld.x - size.width / 2) /
          TILE_SIZE
      ) - 1;

    const maxX =
      Math.floor(
        (centerWorld.x + size.width / 2) /
          TILE_SIZE
      ) + 1;

    const minY =
      Math.floor(
        (centerWorld.y - size.height / 2) /
          TILE_SIZE
      ) - 1;

    const maxY =
      Math.floor(
        (centerWorld.y + size.height / 2) /
          TILE_SIZE
      ) + 1;

    const max = 2 ** level;

    const result: Array<{
      x: number;
      y: number;
      left: number;
      top: number;
      url: string;
    }> = [];

    for (let x = minX; x <= maxX; x += 1) {
      for (let y = minY; y <= maxY; y += 1) {
        const wrappedX =
          ((x % max) + max) % max;

        if (y < 0 || y >= max) continue;

        result.push({
          x,
          y,

          left:
            size.width / 2 +
            x * TILE_SIZE -
            centerWorld.x,

          top:
            size.height / 2 +
            y * TILE_SIZE -
            centerWorld.y,

          url: `https://tile.openstreetmap.org/${level}/${wrappedX}/${y}.png`,
        });
      }
    }

    return result;
  }, [mapCenter, level, size]);

  // ========================================
  // ROUTE LINES
  // ========================================

  const routeLines = useMemo(() => {
    return routePaths.map((route) => ({
      ...route,

      points: route.points.map((p) =>
        screenPoint(
          p,
          mapCenter,
          level,
          size.width,
          size.height
        )
      ),
    }));
  }, [routePaths, mapCenter, level, size]);

  // ========================================
  // SELECT BUS
  // ========================================

  const moveToBus = (bus: BusMarker) => {
    setSelected(bus);

    setMapCenter(bus.location);

    setLevel(Math.max(level, 15));
  };

  // ========================================
  // RENDER
  // ========================================

  return (
    <div
      ref={hostRef}
      className="relative h-full w-full overflow-hidden rounded-[1.5rem] bg-[#dbeafe]"
    >
      {/* MAP LAYER */}

      <div className="absolute inset-0">
        {tiles.map((tile) => (
          <img
            key={`${tile.x}-${tile.y}`}
            src={tile.url}
            alt=""
            className="absolute h-64 w-64 max-w-none select-none"
            style={{
              left: tile.left,
              top: tile.top,
            }}
            draggable={false}
          />
        ))}

        {/* ROUTE SVG */}

        <svg
          className="pointer-events-none absolute inset-0 h-full w-full"
          viewBox={`0 0 ${size.width} ${size.height}`}
          preserveAspectRatio="none"
        >
          {path.length > 1 && (
            <polyline
              points={path
                .map((p) => {
                  const s = screenPoint(
                    p,
                    mapCenter,
                    level,
                    size.width,
                    size.height
                  );

                  return `${s.x},${s.y}`;
                })
                .join(" ")}
              fill="none"
              stroke="#2563eb"
              strokeWidth="5"
              strokeOpacity="0.75"
            />
          )}

          {routeLines.map(
            (route) =>
              route.points.length > 1 && (
                <polyline
                  key={route.id}
                  points={route.points
                    .map((p) => `${p.x},${p.y}`)
                    .join(" ")}
                  fill="none"
                  stroke={route.color}
                  strokeWidth="5"
                  strokeOpacity="0.82"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )
          )}
        </svg>

        {/* LIVE BUS MARKERS */}

        {liveBuses.map((bus) => {
          const point = screenPoint(
            bus.location,
            mapCenter,
            level,
            size.width,
            size.height
          );

          const active =
            selected?.id === bus.id;

          return (
            <button
              key={bus.id}
              type="button"
              onClick={() => moveToBus(bus)}
              className={`absolute -translate-x-1/2 -translate-y-full rounded-xl border-2 border-white px-2 py-1 shadow-lg transition-transform hover:scale-110 ${
                active
                  ? "z-30 scale-110"
                  : "z-20"
              }`}
              style={{
                left: point.x,
                top: point.y,

                background: active
                  ? "#0f766e"
                  : "#0f4c81",
              }}
              title={`${bus.busNumber} — ${bus.status || "Not started"}`}
            >
              <span className="flex items-center gap-1.5 text-[10px] font-black text-white">
                <Bus className="h-3.5 w-3.5" />

                {bus.busNumber}
              </span>

              <span
                className="absolute left-1/2 top-full h-2.5 w-2.5 -translate-x-1/2 -translate-y-1 rotate-45 border-b-2 border-r-2 border-white"
                style={{
                  background: active
                    ? "#0f766e"
                    : "#0f4c81",
                }}
              />
            </button>
          );
        })}
      </div>

      {/* GPS STATUS */}

      <div className="absolute left-3 top-3 z-40 flex items-center gap-2 rounded-xl border border-white/80 bg-white/95 px-3 py-2 shadow-lg">
        <span
          className={`h-2.5 w-2.5 rounded-full ${
            apiError
              ? "bg-red-500"
              : liveBuses.length > 0
                ? "bg-green-500"
                : "bg-yellow-500"
          }`}
        />

        <span className="text-xs font-bold text-slate-700">
          {apiError
            ? "API Connection Error"
            : liveBuses.length > 0
              ? `${liveBuses.length} GPS Bus Connected`
              : loading
                ? "Connecting GPS..."
                : "Waiting for GPS"}
        </span>
      </div>

      {/* MAP CONTROLS */}

      <div className="absolute right-3 top-3 z-40 flex flex-col overflow-hidden rounded-xl border border-white/80 bg-white/95 shadow-lg">
        <button
          type="button"
          onClick={() =>
            setLevel((v) => Math.min(17, v + 1))
          }
          className="grid h-10 w-10 place-items-center hover:bg-slate-50"
          title="Zoom in"
        >
          <Plus className="h-4 w-4" />
        </button>

        <button
          type="button"
          onClick={() =>
            setLevel((v) => Math.max(9, v - 1))
          }
          className="grid h-10 w-10 place-items-center border-t hover:bg-slate-50"
          title="Zoom out"
        >
          <Minus className="h-4 w-4" />
        </button>

        <button
          type="button"
          onClick={() => {
            if (liveBuses.length > 0) {
              moveToBus(liveBuses[0]);
            } else {
              setMapCenter(center);
            }
          }}
          className="grid h-10 w-10 place-items-center border-t hover:bg-slate-50"
          title="Locate bus"
        >
          <LocateFixed className="h-4 w-4" />
        </button>
      </div>

      {/* SELECTED BUS INFORMATION */}

      {selected && (
        <div className="absolute bottom-3 left-3 z-40 max-w-xs rounded-2xl border border-white/80 bg-white/95 p-4 shadow-xl backdrop-blur">
          <div className="mb-2 flex items-center justify-between gap-3">
            <p className="font-black text-ink">
              {selected.busNumber}
            </p>

            <span
              className={`rounded-full px-2 py-1 text-[10px] font-bold ${
                selected.status === "GPS Connected"
                  ? "bg-green-100 text-green-700"
                  : "bg-red-100 text-red-700"
              }`}
            >
              {selected.status || "Unknown"}
            </span>
          </div>

          <p className="text-xs font-semibold text-slate-500">
            Latitude: {selected.location.lat.toFixed(6)}
          </p>

          <p className="text-xs font-semibold text-slate-500">
            Longitude: {selected.location.lng.toFixed(6)}
          </p>

          <p className="mt-1 text-xs font-semibold text-slate-500">
            Occupancy: {selected.occupancy || "Unknown"}
          </p>

          <p className="text-xs font-semibold text-slate-500">
            Next stop: {selected.nextStop || "Not available"}
          </p>

          <p className="text-xs font-semibold text-slate-500">
            ETA: {selected.etaMinutes != null
              ? `${selected.etaMinutes} min`
              : "Not available"}
          </p>

          <p className="mt-1 text-[10px] text-slate-400">
            Last GPS:{" "}
            {selected.lastUpdated
              ? new Date(
                  selected.lastUpdated
                ).toLocaleTimeString()
              : "No GPS fix"}
          </p>

          <button
            type="button"
            onClick={() => setSelected(null)}
            className="mt-3 w-full rounded-lg bg-slate-100 py-2 text-xs font-bold text-slate-600 hover:bg-slate-200"
          >
            Close
          </button>
        </div>
      )}

      {/* NO GPS MESSAGE */}

      {!loading &&
        !apiError &&
        liveBuses.length === 0 && (
          <div className="absolute bottom-4 left-1/2 z-30 -translate-x-1/2 rounded-xl bg-white/95 px-4 py-3 text-center shadow-lg">
            <p className="text-sm font-bold text-slate-700">
              No GPS location available
            </p>

            <p className="text-xs text-slate-500">
              Waiting for bus GPS data
            </p>
          </div>
        )}

      {/* OPENSTREETMAP ATTRIBUTION */}

      <div className="absolute bottom-2 right-3 z-40 rounded-lg bg-white/85 px-2 py-1 text-[9px] font-semibold text-slate-500 shadow-sm">
        © OpenStreetMap contributors
      </div>
    </div>
  );
}
