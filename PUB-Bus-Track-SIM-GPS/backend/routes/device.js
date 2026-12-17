
import express from "express";
import crypto from "node:crypto";

import Bus from "../models/Bus.js";
import Trip from "../models/Trip.js";
import Route from "../models/Route.js";
import GpsPoint from "../models/GpsPoint.js";
import { emitRealtime } from "../lib/realtime.js";

const router = express.Router();

function validCoordinate(lat, lng) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

function normalizeNumber(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function verifyToken(receivedToken, savedToken) {
  if (!receivedToken || !savedToken) return false;

  const received = Buffer.from(receivedToken);
  const saved = Buffer.from(savedToken);

  return (
    received.length === saved.length &&
    crypto.timingSafeEqual(received, saved)
  );
}

// ESP8266 GPS Location API
router.post(["/gps", "/gps/update"], async (req, res) => {
  try {
    const body = req.body || {};

    const deviceId = String(
      body.device_id || body.deviceId || ""
    ).trim();

    const token = String(
      body.device_token || body.deviceToken || ""
    ).trim();

    const lat = normalizeNumber(body.latitude ?? body.lat);
    const lng = normalizeNumber(body.longitude ?? body.lng);

    if (!deviceId || !token || !validCoordinate(lat, lng)) {
      return res.status(400).json({
        ok: false,
        message:
          "device_id, device_token, latitude and longitude are required",
      });
    }

    // Verify GPS device
    const bus = await Bus.findOne({
      gps_device_id: deviceId,
    }).select("+gps_device_token");

    if (!bus || !verifyToken(token, bus.gps_device_token)) {
      return res.status(401).json({
        ok: false,
        message: "Invalid GPS device credentials",
      });
    }

    const receivedAt = new Date().toISOString();

    const speed = normalizeNumber(
      body.speed_kmh ?? body.speed
    );

    const bearing = normalizeNumber(body.bearing);

    const accuracy = normalizeNumber(
      body.accuracy_m ?? body.accuracy
    );

    const satellites = normalizeNumber(body.satellites);

    const deviceTime =
      body.device_time || body.timestamp || null;

    // Find active trip
    let trip = await Trip.findOne({
      bus_id: bus.id,
      status: { $in: ["in_progress", "delayed"] },
    }).sort({ created_at: -1 });

    // Create trip if no active trip exists
    if (!trip) {
      const route = bus.current_route_id
        ? await Route.findOne({ id: bus.current_route_id })
        : null;

      if (!route) {
        return res.status(409).json({
          ok: false,
          message: "No route is assigned to this bus",
        });
      }

      trip = await Trip.create({
        bus_id: bus.id,
        driver_id: bus.driver_id || `gps:${deviceId}`,
        route_id: route.id,
        status: "in_progress",
        start_time: receivedAt,
        gps_source: "esp8266",
        gps_device_id: deviceId,
      });
    }

    // Update current trip location
    trip.current_lat = lat;
    trip.current_lng = lng;
    trip.speed = speed;
    trip.bearing = bearing;
    trip.accuracy = accuracy;
    trip.last_gps_at = receivedAt;
    trip.gps_source = "esp8266";
    trip.gps_device_id = deviceId;

    await trip.save();

    // Update bus device status
    await Bus.updateOne(
      { id: bus.id },
      {
        $set: {
          last_device_at: receivedAt,
          tracking_source: "esp8266",
        },
      }
    );

    // Save GPS history
    const point = await GpsPoint.create({
      bus_id: bus.id,
      trip_id: trip.id,
      device_id: deviceId,
      latitude: lat,
      longitude: lng,
      speed_kmh: speed,
      bearing,
      accuracy_m: accuracy,
      satellites,
      device_time: deviceTime,
      received_at: receivedAt,
      source: "esp8266",
    });

    // Send live location to connected clients
    emitRealtime("gps_update", {
      bus_id: bus.id,
      bus_number: bus.bus_number,
      trip_id: trip.id,
      latitude: lat,
      longitude: lng,
      speed,
      bearing,
      accuracy,
      last_gps_at: receivedAt,
      gps_device_id: deviceId,
      gps_source: "esp8266",
    });

    return res.status(201).json({
      ok: true,
      message: "GPS location received successfully",
      data: {
        bus_id: bus.id,
        bus_number: bus.bus_number,
        trip_id: trip.id,
        gps_point_id: point.id,
        latitude: lat,
        longitude: lng,
        received_at: receivedAt,
        gps_source: "esp8266",
      },
    });
  } catch (err) {
    console.error("GPS device error:", err);

    return res.status(500).json({
      ok: false,
      message: "GPS update failed",
      error: err.message,
    });
  }
});

// ESP8266 Heartbeat API
router.post("/heartbeat", async (req, res) => {
  try {
    const deviceId = String(
      req.body?.device_id || ""
    ).trim();

    const token = String(
      req.body?.device_token || ""
    ).trim();

    if (!deviceId || !token) {
      return res.status(400).json({
        ok: false,
        message: "device_id and device_token are required",
      });
    }

    const bus = await Bus.findOne({
      gps_device_id: deviceId,
    }).select("+gps_device_token");

    if (!bus || !verifyToken(token, bus.gps_device_token)) {
      return res.status(401).json({
        ok: false,
        message: "Invalid GPS device credentials",
      });
    }

    const receivedAt = new Date().toISOString();

    await Bus.updateOne(
      { id: bus.id },
      {
        $set: {
          last_device_at: receivedAt,
        },
      }
    );

    return res.json({
      ok: true,
      message: "Device heartbeat received",
      bus_id: bus.id,
      received_at: receivedAt,
    });
  } catch (err) {
    console.error("GPS heartbeat error:", err);

    return res.status(500).json({
      ok: false,
      message: err.message,
    });
  }
});

export default router;
