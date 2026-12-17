
import express from "express";

import Trip from "../models/Trip.js";
import Bus from "../models/Bus.js";
import Route from "../models/Route.js";
import Issue from "../models/Issue.js";
import UserRole from "../models/UserRole.js";
import GpsPoint from "../models/GpsPoint.js";

import { emitRealtime } from "../lib/realtime.js";
import { requireAuth } from "../middleware/auth.js";

const router = express.Router();

const VALID_OCCUPANCY = ["low", "medium", "high"];

// ========================================
// DISTANCE CALCULATION
// ========================================

function distanceKm(a, b) {
  const R = 6371;

  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;

  const la1 = (a.lat * Math.PI) / 180;
  const la2 = (b.lat * Math.PI) / 180;

  const x =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(la1) *
      Math.cos(la2) *
      Math.sin(dLng / 2) ** 2;

  return R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

// ========================================
// ETA CALCULATION
// ========================================

function etaFor(route, lat, lng) {
  if (
    !route?.stops?.length ||
    typeof lat !== "number" ||
    typeof lng !== "number"
  ) {
    return {
      nextStop: null,
      etaMinutes: null,
      distanceKm: null,
    };
  }

  const current = { lat, lng };

  let nearestIndex = 0;
  let nearestDistance = Infinity;

  route.stops.forEach((stop, index) => {
    const position = stop.position || stop;

    if (
      typeof position?.lat !== "number" ||
      typeof position?.lng !== "number"
    ) {
      return;
    }

    const d = distanceKm(current, position);

    if (d < nearestDistance) {
      nearestDistance = d;
      nearestIndex = index;
    }
  });

  const next =
    route.stops[
      Math.min(nearestIndex + 1, route.stops.length - 1)
    ];

  if (!next) {
    return {
      nextStop: null,
      etaMinutes: null,
      distanceKm: null,
    };
  }

  const position = next.position || next;

  const km = distanceKm(current, position);

  const minutes = Math.max(
    1,
    Math.round((km / 25) * 60)
  );

  return {
    nextStop: next.name,
    etaMinutes: minutes,
    distanceKm: Number(km.toFixed(2)),
  };
}

// ========================================
// DRIVER ROLE
// ========================================

async function driverRole(req, res, next) {
  try {
    const role = await UserRole.findOne({
      user_id: req.user.id,
    }).lean();

    if (role?.role !== "driver") {
      return res.status(403).json({
        message: "Driver access required",
      });
    }

    next();
  } catch (err) {
    res.status(500).json({
      message: err.message,
    });
  }
}

// ========================================
// GET MY ACTIVE TRIP
// ========================================

router.get("/mine", requireAuth, async (req, res) => {
  try {
    const roleDoc = await UserRole.findOne({
      user_id: req.user.id,
    }).lean();

    const filter =
      roleDoc?.role === "driver"
        ? {
            driver_id: req.user.id,
            status: { $in: ["in_progress", "delayed"] },
          }
        : {
            status: { $in: ["in_progress", "delayed"] },
          };

    const trip = await Trip.findOne(filter)
      .sort({ created_at: -1 })
      .lean();

    if (!trip) {
      return res.json({ data: null });
    }

    const [bus, route] = await Promise.all([
      Bus.findOne({ id: trip.bus_id }).lean(),
      Route.findOne({ id: trip.route_id }).lean(),
    ]);

    const eta = route
      ? etaFor(route, trip.current_lat, trip.current_lng)
      : {};

    res.json({
      data: {
        ...trip,
        bus: bus
          ? {
              id: bus.id,
              bus_number: bus.bus_number,
              capacity: bus.capacity,
              gps_device_id: bus.gps_device_id,
            }
          : null,
        route,
        ...eta,
      },
    });
  } catch (err) {
    res.status(500).json({
      message: err.message,
    });
  }
});

// ========================================
// LIVE BUS TRACKING
// Uses Trip location first,
// then latest MongoDB GPS history.
// ========================================

router.get("/live", async (_req, res) => {
  try {
    const [buses, routes, trips] = await Promise.all([
      Bus.find({}).lean(),

      Route.find({}).lean(),

      Trip.find({
        status: { $in: ["in_progress", "delayed"] },
      }).lean(),
    ]);

    const busKeys = buses.flatMap((bus) => [
      String(bus.id),
      String(bus._id),
    ]);

    const gpsPoints = await GpsPoint.find({
      bus_id: { $in: busKeys },
    })
      .sort({ received_at: -1 })
      .lean();

    const latestGpsMap = {};

    gpsPoints.forEach((gps) => {
      const key = String(gps.bus_id);

      if (!latestGpsMap[key]) {
        latestGpsMap[key] = gps;
      }
    });

    const routeMap = Object.fromEntries(
      routes.map((route) => [route.id, route])
    );

    const tripMap = Object.fromEntries(
      trips.map((trip) => [String(trip.bus_id), trip])
    );

    const data = buses.map((bus) => {
      const trip = tripMap[String(bus.id)] || null;

      const gps =
        latestGpsMap[String(bus.id)] ||
        latestGpsMap[String(bus._id)] ||
        null;

      const currentLat =
        trip?.current_lat ?? gps?.latitude ?? null;

      const currentLng =
        trip?.current_lng ?? gps?.longitude ?? null;

      const route =
        routeMap[trip?.route_id || bus.current_route_id] ||
        null;

      const eta =
        route &&
        typeof currentLat === "number" &&
        typeof currentLng === "number"
          ? etaFor(route, currentLat, currentLng)
          : {
              nextStop: null,
              etaMinutes: null,
              distanceKm: null,
            };

      const lastGpsAt =
        trip?.last_gps_at ||
        gps?.received_at ||
        null;

      const lastDeviceAt =
        bus.last_device_at || lastGpsAt;

      const deviceOnline = Boolean(
        lastDeviceAt &&
        Date.now() -
          new Date(lastDeviceAt).getTime() <
          45000
      );

      return {
        bus_id: bus.id,
        bus_number: bus.bus_number,
        bus_status: bus.status,

        route_id: route?.id || bus.current_route_id || null,
        route_name: route?.name || null,
        route,

        trip_id: trip?.id || null,

        trip_status:
          trip?.status || "not_started",

        current_lat: currentLat,
        current_lng: currentLng,

        speed:
          trip?.speed ??
          gps?.speed_kmh ??
          null,

        bearing:
          trip?.bearing ??
          gps?.bearing ??
          null,

        accuracy:
          trip?.accuracy ??
          gps?.accuracy_m ??
          null,

        occupancy: trip?.occupancy ?? "low",

        last_gps_at: lastGpsAt,

        gps_device_id:
          bus.gps_device_id || null,

        last_device_at: lastDeviceAt,

        device_online: deviceOnline,

        tracking_source:
          bus.tracking_source || "esp8266",

        updated_at:
          gps?.received_at ||
          trip?.updated_at ||
          trip?.created_at ||
          bus.created_at,

        ...eta,
      };
    });

    res.json({
      data,
      serverTime: new Date().toISOString(),
    });
  } catch (err) {
    console.error("LIVE TRACKING ERROR:", err);

    res.status(500).json({
      success: false,
      message: err.message,
    });
  }
});

// ========================================
// START TRIP
// ========================================

router.post("/start", requireAuth, driverRole, async (req, res) => {
  try {
    const {
      busId,
      routeId,
      occupancy = "low",
    } = req.body;

    if (!VALID_OCCUPANCY.includes(occupancy)) {
      return res.status(400).json({
        message: "Invalid occupancy",
      });
    }

    const active = await Trip.findOne({
      driver_id: req.user.id,
      status: { $in: ["in_progress", "delayed"] },
    });

    if (active) {
      return res.status(409).json({
        message: "You already have an active trip",
        trip: active.toJSON(),
      });
    }

    let bus = busId
      ? await Bus.findOne({ id: busId })
      : null;

    if (busId && bus && bus.driver_id !== req.user.id) {
      return res.status(403).json({
        message:
          "This bus is not assigned to the current driver",
      });
    }

    if (!bus) {
      bus = await Bus.findOne({
        driver_id: req.user.id,
        status: "active",
      });
    }

    if (!bus) {
      return res.status(404).json({
        message:
          "No active bus is assigned to this driver. Ask an admin to assign a bus first.",
      });
    }

    const route = routeId
      ? await Route.findOne({ id: routeId })
      : await Route.findOne({
          id: bus.current_route_id,
        });

    if (!route) {
      return res.status(404).json({
        message: "No route is assigned to this bus",
      });
    }

    const trip = await Trip.create({
      bus_id: bus.id,
      driver_id: req.user.id,
      route_id: route.id,
      status: "in_progress",
      start_time: new Date().toISOString(),
      occupancy,
    });

    await Bus.updateOne(
      { id: bus.id },
      {
        $set: {
          current_route_id: route.id,
        },
      }
    );

    emitRealtime("trip_update", {
      trip: trip.toJSON(),
      bus: bus.toJSON(),
      route: route.toJSON(),
    });

    res.status(201).json({
      data: trip.toJSON(),
      bus: bus.toJSON(),
      route: route.toJSON(),
    });
  } catch (err) {
    res.status(500).json({
      message: err.message,
    });
  }
});

// ========================================
// UPDATE TRIP LOCATION
// ========================================

router.patch(
  "/:tripId/location",
  requireAuth,
  driverRole,
  async (req, res) => {
    try {
      const {
        lat,
        lng,
        speed = null,
        bearing = null,
        accuracy = null,
      } = req.body;

      if (
        ![lat, lng].every(
          (v) => typeof v === "number" && Number.isFinite(v)
        ) ||
        lat < -90 ||
        lat > 90 ||
        lng < -180 ||
        lng > 180
      ) {
        return res.status(400).json({
          message:
            "Valid latitude and longitude are required",
        });
      }

      const receivedAt = new Date().toISOString();

      const trip = await Trip.findOneAndUpdate(
        {
          id: req.params.tripId,
          driver_id: req.user.id,
          status: { $in: ["in_progress", "delayed"] },
        },
        {
          $set: {
            current_lat: lat,
            current_lng: lng,
            speed,
            bearing,
            accuracy,
            last_gps_at: receivedAt,
            gps_source: "driver-phone",
          },
        },
        { new: true }
      );

      if (!trip) {
        return res.status(404).json({
          message: "Active trip not found",
        });
      }

      await Promise.all([
        Bus.updateOne(
          { id: trip.bus_id },
          {
            $set: {
              last_device_at: receivedAt,
              tracking_source: "driver-phone",
            },
          }
        ),

        GpsPoint.create({
          bus_id: trip.bus_id,
          trip_id: trip.id,
          device_id: `phone:${req.user.id}`,
          latitude: lat,
          longitude: lng,
          speed_kmh: speed,
          bearing,
          accuracy_m: accuracy,
          received_at: receivedAt,
          source: "driver-phone",
        }),
      ]);

      emitRealtime("gps_update", {
        trip: trip.toJSON(),
      });

      emitRealtime("trip_update", {
        trip: trip.toJSON(),
      });

      res.json({
        data: trip.toJSON(),
      });
    } catch (err) {
      res.status(500).json({
        message: err.message,
      });
    }
  }
);

// ========================================
// UPDATE TRIP STATUS
// ========================================

router.patch(
  "/:tripId/status",
  requireAuth,
  driverRole,
  async (req, res) => {
    try {
      const { status } = req.body;

      if (
        ![
          "in_progress",
          "delayed",
          "completed",
          "cancelled",
        ].includes(status)
      ) {
        return res.status(400).json({
          message: "Invalid trip status",
        });
      }

      const trip = await Trip.findOneAndUpdate(
        {
          id: req.params.tripId,
          driver_id: req.user.id,
          status: { $in: ["in_progress", "delayed"] },
        },
        {
          $set: {
            status,
            ...(status === "completed" ||
            status === "cancelled"
              ? { end_time: new Date().toISOString() }
              : {}),
          },
        },
        { new: true }
      );

      if (!trip) {
        return res.status(404).json({
          message: "Active trip not found",
        });
      }

      emitRealtime("trip_update", {
        trip: trip.toJSON(),
      });

      res.json({
        data: trip.toJSON(),
      });
    } catch (err) {
      res.status(500).json({
        message: err.message,
      });
    }
  }
);

// ========================================
// UPDATE OCCUPANCY
// ========================================

router.patch(
  "/:tripId/occupancy",
  requireAuth,
  driverRole,
  async (req, res) => {
    try {
      if (!VALID_OCCUPANCY.includes(req.body?.occupancy)) {
        return res.status(400).json({
          message: "Invalid occupancy",
        });
      }

      const trip = await Trip.findOneAndUpdate(
        {
          id: req.params.tripId,
          driver_id: req.user.id,
          status: { $in: ["in_progress", "delayed"] },
        },
        {
          $set: {
            occupancy: req.body.occupancy,
          },
        },
        { new: true }
      );

      if (!trip) {
        return res.status(404).json({
          message: "Active trip not found",
        });
      }

      emitRealtime("trip_update", {
        trip: trip.toJSON(),
      });

      res.json({
        data: trip.toJSON(),
      });
    } catch (err) {
      res.status(500).json({
        message: err.message,
      });
    }
  }
);

// ========================================
// SOS
// ========================================

router.post("/sos", requireAuth, driverRole, async (req, res) => {
  try {
    const {
      tripId,
      lat,
      lng,
      message = "Driver emergency alert",
    } = req.body;

    const issue = await Issue.create({
      user_id: req.user.id,
      title: "SOS / Emergency Alert",
      description:
        `${message}` +
        `${
          typeof lat === "number" &&
          typeof lng === "number"
            ? ` | Location: ${lat}, ${lng}`
            : ""
        }` +
        `${tripId ? ` | Trip: ${tripId}` : ""}`,
      category: "emergency",
      status: "pending",
    });

    if (tripId) {
      const trip = await Trip.findOneAndUpdate(
        {
          id: tripId,
          driver_id: req.user.id,
        },
        {
          $set: {
            status: "delayed",
          },
        },
        { new: true }
      );

      if (trip) {
        emitRealtime("sos", {
          issue: issue.toJSON(),
          trip: trip.toJSON(),
        });
      }
    } else {
      emitRealtime("sos", {
        issue: issue.toJSON(),
      });
    }

    res.status(201).json({
      data: issue.toJSON(),
      message: "Emergency alert sent to the admin queue",
    });
  } catch (err) {
    res.status(500).json({
      message: err.message,
    });
  }
});

// ========================================
// BUS GPS HISTORY
// ========================================

router.get(
  "/bus/:busId/history",
  requireAuth,
  async (req, res) => {
    try {
      const limit = Math.min(
        Math.max(Number(req.query.limit) || 200, 1),
        2000
      );

      const bus = await Bus.findOne({
        $or: [
          { id: req.params.busId },
          { _id: req.params.busId },
        ],
      }).lean();

      if (!bus) {
        return res.status(404).json({
          message: "Bus not found",
        });
      }

      const data = await GpsPoint.find({
        bus_id: {
          $in: [String(bus.id), String(bus._id)],
        },
      })
        .sort({ received_at: -1 })
        .limit(limit)
        .lean();

      res.json({ data });
    } catch (err) {
      res.status(500).json({
        message: err.message,
      });
    }
  }
);

// ========================================
// ETA
// ========================================

router.get("/eta/:tripId", async (req, res) => {
  try {
    const trip = await Trip.findOne({
      id: req.params.tripId,
    }).lean();

    if (!trip) {
      return res.status(404).json({
        message: "Trip not found",
      });
    }

    const route = await Route.findOne({
      id: trip.route_id,
    }).lean();

    res.json({
      data: etaFor(
        route,
        trip.current_lat,
        trip.current_lng
      ),
    });
  } catch (err) {
    res.status(500).json({
      message: err.message,
    });
  }
});

export default router;
