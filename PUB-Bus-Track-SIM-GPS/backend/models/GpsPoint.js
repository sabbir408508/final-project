
import mongoose from "mongoose";
import { idPlugin } from "../lib/idPlugin.js";

const gpsPointSchema = new mongoose.Schema(
  {
    bus_id: {
      type: String,
      required: true,
      index: true,
    },
    trip_id: {
      type: String,
      default: null,
      index: true,
    },
    device_id: {
      type: String,
      default: null,
    },
    latitude: {
      type: Number,
      required: true,
    },
    longitude: {
      type: Number,
      required: true,
    },
    speed_kmh: {
      type: Number,
      default: 0,
    },
    bearing: {
      type: Number,
      default: null,
    },
    satellites: {
      type: Number,
      default: null,
    },
    device_time: {
      type: String,
      default: null,
    },
    received_at: {
      type: Date,
      default: Date.now,
    },
    source: {
      type: String,
      default: "esp8266",
    },
  },
  { timestamps: false }
);

gpsPointSchema.plugin(idPlugin);

export default mongoose.model("GpsPoint", gpsPointSchema);
