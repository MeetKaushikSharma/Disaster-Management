/**
 * DisasterEvent Schema
 *
 * Represents a single disaster alert zone created by an admin.
 * Supports two zone shapes:
 *   - polygon : arbitrary multi-vertex GeoJSON polygon
 *   - radius  : circle defined by a centre point + radiusKm
 *
 * Turf.js is used server-side to evaluate point-in-polygon and buffer
 * containment; the GeoJSON geometry is stored here verbatim so that
 * Turf can consume it directly without extra mapping.
 */

const mongoose = require('mongoose');

// ── Severity tiers (Supports both legacy and NDMA/IMD standard tiers) ─────────
const SEVERITY_LEVELS = [
  'Low', 'Medium', 'High', 'Critical',
  'Advisory', 'Watch', 'Warning', 'Emergency',
];

// ── Disaster type vocabulary (India NDMA / IMD Hazard Taxonomy) ───────────────
const DISASTER_TYPES = [
  'Flood',
  'FlashFlood',
  'HeavyRainfall',
  'UrbanWaterlogging',
  'Storm',
  'Earthquake',
  'Cyclone',
  'Landslide',
  'Fire',
  'Tsunami',
  'Drought',
  'Heatwave',
  'Coldwave',
  'ChemicalSpill',
  'Other',
];

// ── Event lifecycle status ───────────────────────────────────────────────────
const EVENT_STATUSES = [
  'draft',
  'pending_approval',
  'approved',
  'published',
  'active',
  'retracted',
  'expired',
  'cancelled',
];

// ── Helper functions for coordinate normalization ───────────────────────────
function normalizeLng(lng) {
  const n = Number(lng);
  if (isNaN(n)) return 0;
  if (n === 180) return 180;
  let wrapped = (n + 180) % 360;
  if (wrapped < 0) wrapped += 360;
  return Number((wrapped - 180).toFixed(6));
}

function clampLat(lat) {
  const n = Number(lat);
  if (isNaN(n)) return 0;
  return Number(Math.max(-90, Math.min(90, n)).toFixed(6));
}

// ── Sub-schema: GeoJSON Point (centre for radius-type zones) ──────────────────
const pointSchema = new mongoose.Schema(
  {
    type: { type: String, enum: ['Point'], default: 'Point' },
    coordinates: {
      type: [Number], // [longitude, latitude]
      validate: {
        validator: (v) =>
          Array.isArray(v) &&
          v.length === 2 &&
          !isNaN(v[0]) &&
          !isNaN(v[1]) &&
          v[0] >= -180 &&
          v[0] <= 180 &&
          v[1] >= -90 &&
          v[1] <= 90,
        message: 'coordinates must be [longitude (-180 to 180), latitude (-90 to 90)]',
      },
    },
  },
  { _id: false }
);

// ── Sub-schema: GeoJSON Polygon (for arbitrary drawn zones) ───────────────────
const polygonSchema = new mongoose.Schema(
  {
    type: { type: String, enum: ['Polygon'], default: 'Polygon' },
    coordinates: {
      type: [[[Number]]], // array of linear rings [[[lng, lat], …]]
      validate: {
        validator: (rings) => rings.length > 0 && rings[0].length >= 4,
        message: 'A polygon ring must have at least 4 positions (closed)',
      },
    },
  },
  { _id: false }
);

// ── Main schema ───────────────────────────────────────────────────────────────
const disasterEventSchema = new mongoose.Schema(
  {
    // ── Identity ──────────────────────────────────────────────────────────────
    title: {
      type: String,
      required: [true, 'Event title is required'],
      trim: true,
      maxlength: [120, 'Title must be ≤ 120 characters'],
    },

    type: {
      type: String,
      required: [true, 'Disaster type is required'],
      enum: { values: DISASTER_TYPES, message: '{VALUE} is not a valid disaster type' },
    },

    severity: {
      type: String,
      required: [true, 'Severity is required'],
      enum: { values: SEVERITY_LEVELS, message: '{VALUE} is not a valid severity level' },
    },

    description: {
      type: String,
      trim: true,
      maxlength: [2000, 'Description must be ≤ 2000 characters'],
    },

    // ── Regional / Administrative Targeting (India) ───────────────────────────
    targetStates: {
      type: [String],
      default: ['Uttar Pradesh'],
    },

    targetDistricts: {
      type: [String],
      default: ['Varanasi'],
    },

    state: {
      type: String,
      trim: true,
      default: 'Uttar Pradesh',
    },

    district: {
      type: String,
      trim: true,
      default: 'Varanasi',
    },

    // ── Multi-language Content (Hindi & Regional) ─────────────────────────────
    translations: {
      hi: {
        title: { type: String, trim: true },
        description: { type: String, trim: true },
      },
    },

    // ── Zone definition ───────────────────────────────────────────────────────
    zoneType: {
      type: String,
      required: true,
      enum: ['polygon', 'radius'],
    },

    // Used when zoneType === 'polygon'
    polygon: polygonSchema,

    // Used when zoneType === 'radius'
    centre: pointSchema,
    radiusKm: {
      type: Number,
      min: [0.1, 'Radius must be at least 0.1 km'],
      max: [10000, 'Radius must be ≤ 10000 km'],
    },

    // Extra fan-out buffer around the primary zone to catch "nearby" users
    bufferRadiusKm: {
      type: Number,
      default: 5,
      min: 0,
      max: 100,
    },

    // When true, circulate alert push to every registered device (global broadcast)
    broadcastToAll: {
      type: Boolean,
      default: false,
    },

    // Origin of event creation
    source: {
      type: String,
      enum: ['admin', 'ai_promotion', 'telegram_hitl'],
      default: 'admin',
    },

    // ── Linked resources ──────────────────────────────────────────────────────
    safetyGuideId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SafetyGuide',
    },

    // ── Lifecycle & SDMA Approval Flow ────────────────────────────────────────
    status: {
      type: String,
      enum: EVENT_STATUSES,
      default: 'active',
    },

    approvalWorkflow: {
      submittedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AdminUser',
      },
      submittedAt: Date,
      approvedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AdminUser',
      },
      approvedAt: Date,
      reviewNotes: {
        type: String,
        trim: true,
        maxlength: 1000,
      },
    },

    expiresAt: {
      type: Date,
      index: { expireAfterSeconds: 0 }, // TTL index — auto-removes from collection
    },

    // ── Retraction / false-alarm correction ───────────────────────────────────
    retractedAt: Date,
    retractedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AdminUser',
    },
    correctionMessage: {
      type: String,
      trim: true,
      maxlength: [500, 'Correction message must be ≤ 500 characters'],
    },

    // ── Admin authorship ──────────────────────────────────────────────────────
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AdminUser',
      required: false,
    },

    // ── OASIS CAP 1.2 Standards Metadata ─────────────────────────────────────
    capIdentifier: {
      type: String,
      trim: true,
      unique: true,
      sparse: true,
    },
    urgency: {
      type: String,
      enum: ['Immediate', 'Expected', 'Future', 'Past', 'Unknown'],
      default: 'Expected',
    },
    certainty: {
      type: String,
      enum: ['Observed', 'Likely', 'Possible', 'Unlikely', 'Unknown'],
      default: 'Likely',
    },

    // ── Notification tracking ─────────────────────────────────────────────────
    alertsSentCount: { type: Number, default: 0 },
    lastAlertSentAt: Date,
  },
  {
    timestamps: true, // adds createdAt, updatedAt automatically
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

// ── Indexes ───────────────────────────────────────────────────────────────────
disasterEventSchema.index({ status: 1, createdAt: -1 });
disasterEventSchema.index({ type: 1, severity: 1 });
disasterEventSchema.index({ targetStates: 1, status: 1 });
disasterEventSchema.index({ targetDistricts: 1, status: 1 });
disasterEventSchema.index({ state: 1, district: 1, status: 1 });
disasterEventSchema.index({ 'centre': '2dsphere' }); // geospatial queries on radius events

// ── Validation: ensure zone fields and sync state/district arrays ────────────
disasterEventSchema.pre('validate', function (next) {
  // Sync targetStates and state for backward compatibility
  if (Array.isArray(this.targetStates) && this.targetStates.length > 0) {
    if (!this.state || this.state === 'Uttar Pradesh') {
      this.state = this.targetStates[0];
    }
  } else if (this.state) {
    this.targetStates = [this.state];
  }

  // Sync targetDistricts and district for backward compatibility
  if (Array.isArray(this.targetDistricts) && this.targetDistricts.length > 0) {
    if (!this.district || this.district === 'Varanasi') {
      this.district = this.targetDistricts[0];
    }
  } else if (this.district) {
    this.targetDistricts = [this.district];
  }

  if (this.zoneType === 'polygon') {
    if (!this.polygon || !this.polygon.coordinates) {
      return next(new Error('polygon.coordinates are required when zoneType is "polygon"'));
    }
    // Normalize polygon coordinates within valid geo bounds [-180, 180] and [-90, 90]
    if (Array.isArray(this.polygon.coordinates)) {
      this.polygon.coordinates = this.polygon.coordinates.map((ring) => {
        if (!Array.isArray(ring)) return ring;
        const cleanRing = ring.map(([lng, lat]) => [
          normalizeLng(lng),
          clampLat(lat),
        ]);
        if (cleanRing.length >= 3) {
          const first = cleanRing[0];
          const last = cleanRing[cleanRing.length - 1];
          if (first[0] !== last[0] || first[1] !== last[1]) {
            cleanRing.push([first[0], first[1]]);
          }
        }
        return cleanRing;
      });
    }
  } else if (this.zoneType === 'radius') {
    if (!this.centre || !this.centre.coordinates) {
      return next(new Error('centre.coordinates are required when zoneType is "radius"'));
    }
    if (this.radiusKm == null) {
      return next(new Error('radiusKm is required when zoneType is "radius"'));
    }
    // Normalize center coordinates within valid geo bounds [-180, 180] and [-90, 90]
    if (Array.isArray(this.centre.coordinates) && this.centre.coordinates.length === 2) {
      this.centre.coordinates = [
        normalizeLng(this.centre.coordinates[0]),
        clampLat(this.centre.coordinates[1]),
      ];
    }
  }
  next();
});

// Post-init hook: Ensure old documents loaded from DB have targetStates and targetDistricts arrays populated
disasterEventSchema.post('init', function () {
  if ((!this.targetStates || this.targetStates.length === 0) && this.state) {
    this.targetStates = [this.state];
  }
  if ((!this.targetDistricts || this.targetDistricts.length === 0) && this.district) {
    this.targetDistricts = [this.district];
  }
});

// ── Virtual: is the event currently active? ───────────────────────────────────
disasterEventSchema.virtual('isLive').get(function () {
  return (
    (this.status === 'active' || this.status === 'published') &&
    (!this.expiresAt || this.expiresAt > new Date())
  );
});

module.exports = mongoose.model('DisasterEvent', disasterEventSchema);
module.exports.SEVERITY_LEVELS = SEVERITY_LEVELS;
module.exports.DISASTER_TYPES = DISASTER_TYPES;
module.exports.EVENT_STATUSES = EVENT_STATUSES;
