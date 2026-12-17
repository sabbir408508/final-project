
import express from "express";
import http from "node:http";
import { Server as SocketIOServer } from "socket.io";
import jwt from "jsonwebtoken";
import cors from "cors";
import dotenv from "dotenv";
import mongoose from "mongoose";

import Bus from "./models/Bus.js";
import GpsPoint from "./models/GpsPoint.js";
import Trip from "./models/Trip.js";

import authRoutes from "./routes/auth.js";
import dbRoutes from "./routes/db.js";
import issuesRoutes from "./routes/issues.js";
import trackingRoutes from "./routes/tracking.js";
import deviceRoutes from "./routes/device.js";
import adminRoutes from "./routes/admin.js";
import resourceRoutes from "./routes/resources.js";

import { attachUser } from "./middleware/auth.js";
import { setRealtimeServer } from "./lib/realtime.js";

dotenv.config();

const required = ["MONGODB_URI", "JWT_SECRET"];
const missing = required.filter((key) => !process.env[key]);

if (missing.length) {
  console.error("Missing environment variables:", missing.join(", "));
  process.exit(1);
}

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
app.use(express.json({ limit: "2mb" }));

const httpServer = http.createServer(app);

const io = new SocketIOServer(httpServer, {
  cors: {
    origin: process.env.CLIENT_URL
      ? process.env.CLIENT_URL.split(",").map((v) => v.trim())
      : "*",
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE"],
  },
});

// ========================================
// SOCKET AUTHENTICATION
// ========================================

io.use((socket, next) => {
  const token = socket.handshake.auth?.token;

  if (!token) {
    return next(new Error("Authentication required"));
  }

  try {
    socket.user = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch {
    next(new Error("Invalid session"));
  }
});

io.on("connection", (socket) => {
  console.log("Socket connected:", socket.id);

  socket.emit("connected", {
    ok: true,
    serverTime: new Date().toISOString(),
  });

  socket.on("disconnect", () => {
    console.log("Socket disconnected:", socket.id);
  });
});

setRealtimeServer(io);

// ========================================
// DATABASE MIDDLEWARE
// ========================================

function requireDb(req, res, next) {
  if (mongoose.connection.readyState === 1) {
    return next();
  }

  return res.status(503).json({
    success: false,
    message: "MongoDB is not connected",
  });
}

// ========================================
// HEALTH CHECK
// ========================================

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    db: mongoose.connection.readyState === 1
      ? "connected"
      : "disconnected",
  });
});

// ========================================
// ESP8266 GPS LOCATION API
// POST /api/bus-location
// ========================================

app.post("/api/bus-location", requireDb, async (req, res) => {
  try {
    const {
      bus_number,
      busId,
      device_id,
      deviceId,
      latitude,
      longitude,
      speed,
      speed_kmh,
      bearing,
      satellites,
      device_time,
      source,
    } = req.body;

    const busNumber = bus_number || busId;

    const lat = Number(latitude);
    const lng = Number(longitude);

    if (
      !busNumber ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      lat < -90 ||
      lat > 90 ||
      lng < -180 ||
      lng > 180
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid GPS data",
      });
    }

    // Find bus
    const bus = await Bus.findOne({
      bus_number: busNumber,
    });

    if (!bus) {
      return res.status(404).json({
        success: false,
        message: `Bus ${busNumber} not found`,
      });
    }

    const currentTime = new Date();
    const busIdValue = bus.id || bus._id.toString();

    const gpsDeviceId =
      device_id ||
      deviceId ||
      bus.gps_device_id ||
      `ESP8266-${bus.bus_number}`;

    const parsedSpeed = Number(speed_kmh ?? speed ?? 0);
    const parsedBearing =
      bearing == null ? null : Number(bearing);
    const parsedSatellites =
      satellites == null ? null : Number(satellites);

    // Fixed coordinates must not be presented as satellite GPS.
    const locationSource =
      source === "fixed-coordinate"
        ? "fixed-coordinate"
        : "esp8266";

    // ====================================
    // SAVE GPS HISTORY
    // ====================================

    const gpsPoint = await GpsPoint.create({
      bus_id: busIdValue,
      trip_id: null,
      device_id: gpsDeviceId,
      latitude: lat,
      longitude: lng,
      speed_kmh: Number.isFinite(parsedSpeed) ? parsedSpeed : 0,
      bearing:
        Number.isFinite(parsedBearing) ? parsedBearing : null,
      satellites:
        Number.isFinite(parsedSatellites)
          ? parsedSatellites
          : null,
      device_time: device_time || null,
      received_at: currentTime,
      source: locationSource,
    });

    // ====================================
    // UPDATE BUS
    // ====================================

    bus.tracking_source = "esp8266";
    bus.last_device_at = currentTime.toISOString();

    if (!bus.gps_device_id) {
      bus.gps_device_id = gpsDeviceId;
    }

    await bus.save();

    // ====================================
    // UPDATE ACTIVE TRIP IF AVAILABLE
    // ====================================

    const activeTrip = await Trip.findOne({
      bus_id: busIdValue,
      status: { $in: ["in_progress", "delayed"] },
    });

    if (activeTrip) {
      activeTrip.current_lat = lat;
      activeTrip.current_lng = lng;
      activeTrip.speed_kmh = gpsPoint.speed_kmh;
      activeTrip.bearing = gpsPoint.bearing;
      activeTrip.last_gps_at = currentTime.toISOString();
      activeTrip.gps_source = locationSource;
      await activeTrip.save();

      gpsPoint.trip_id = activeTrip.id || activeTrip._id.toString();
      await gpsPoint.save();
    }

    // ====================================
    // REALTIME SOCKET UPDATE
    // ====================================

    const liveData = {
      bus_id: busIdValue,
      bus_number: bus.bus_number,
      device_id: gpsDeviceId,
      latitude: lat,
      longitude: lng,
      speed_kmh: gpsPoint.speed_kmh,
      bearing: gpsPoint.bearing,
      satellites: gpsPoint.satellites,
      received_at: currentTime.toISOString(),
      gps_source: locationSource,
      gps_connected: true,
      trip_id: activeTrip
        ? activeTrip.id || activeTrip._id.toString()
        : null,
    };

    io.emit("bus:location", liveData);

    console.log("\n========== PUB BUS TRACER ==========");
    console.log("Bus:", bus.bus_number);
    console.log("Device:", gpsDeviceId);
    console.log("Latitude:", lat);
    console.log("Longitude:", lng);
    console.log("GPS History: SAVED");
    console.log("Active Trip:", activeTrip ? "UPDATED" : "NOT FOUND");
    console.log("Socket Event: bus:location");
    console.log("====================================");

    return res.status(200).json({
      success: true,
      message: "GPS location saved successfully",
      data: liveData,
    });

  } catch (error) {
    console.error("GPS API Error:", error);

    return res.status(500).json({
      success: false,
      message: "GPS processing failed",
      error: error.message,
    });
  }
});

// ========================================
// EXISTING API ROUTES
// ========================================

app.use(attachUser);

app.use("/api/auth", requireDb, authRoutes);
app.use("/api/db", requireDb, dbRoutes);
app.use("/api/issues", requireDb, issuesRoutes);
app.use("/api/tracking", requireDb, trackingRoutes);
app.use("/api/device", requireDb, deviceRoutes);
app.use("/api/admin", requireDb, adminRoutes);
app.use("/api", requireDb, resourceRoutes);

// ========================================
// 404
// ========================================

app.use("/api", (req, res) => {
  res.status(404).json({
    success: false,
    message: `No such API route: ${req.method} ${req.originalUrl}`,
  });
});

// ========================================
// ERROR HANDLER
// ========================================

app.use((err, req, res, next) => {
  console.error("Server Error:", err);

  res.status(500).json({
    success: false,
    message: "Server error",
  });
});

// ========================================
// DATABASE + SERVER START
// ========================================

async function startServer() {
  try {
    await mongoose.connect(process.env.MONGODB_URI, {
      serverSelectionTimeoutMS: 8000,
    });

    console.log("MongoDB Connected Successfully");

    httpServer.listen(PORT, "0.0.0.0", () => {
      console.log("--------------------------------");
      console.log("PUB BUS TRACER BACKEND");
      console.log("--------------------------------");
      console.log(`API: http://localhost:${PORT}`);
      console.log(`GPS: http://localhost:${PORT}/api/bus-location`);
      console.log("Socket.io: READY");
      console.log("--------------------------------");
    });

  } catch (error) {
    console.error("MongoDB Connection Error:", error.message);
    console.log("Retrying in 5 seconds...");
    setTimeout(startServer, 5000);
  }
}

mongoose.connection.on("disconnected", () => {
  console.warn("MongoDB Disconnected");
});

mongoose.connection.on("reconnected", () => {
  console.log("MongoDB Reconnected");
});

startServer();
