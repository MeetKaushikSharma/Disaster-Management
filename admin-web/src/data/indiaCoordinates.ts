/**
 * India Geographic Coordinates Reference
 *
 * Provides approximate latitude, longitude, and zoom levels for Indian states,
 * union territories, and key disaster-prone districts/cities.
 */

export interface GeoLocation {
  lat: number;
  lng: number;
  zoom: number;
}

// ── State / UT Centers ─────────────────────────────────────────────────────────
export const STATE_COORDINATES: Record<string, GeoLocation> = {
  'Andhra Pradesh': { lat: 15.9129, lng: 79.7400, zoom: 7 },
  'Arunachal Pradesh': { lat: 28.2180, lng: 94.7278, zoom: 7 },
  'Assam': { lat: 26.2006, lng: 92.9376, zoom: 7 },
  'Bihar': { lat: 25.0961, lng: 85.3131, zoom: 7 },
  'Chhattisgarh': { lat: 21.2787, lng: 81.8661, zoom: 7 },
  'Goa': { lat: 15.2993, lng: 74.1240, zoom: 10 },
  'Gujarat': { lat: 22.2587, lng: 71.1924, zoom: 7 },
  'Haryana': { lat: 29.0588, lng: 76.0856, zoom: 8 },
  'Himachal Pradesh': { lat: 31.1048, lng: 77.1734, zoom: 8 },
  'Jharkhand': { lat: 23.6102, lng: 85.2799, zoom: 7 },
  'Karnataka': { lat: 15.3173, lng: 75.7139, zoom: 7 },
  'Kerala': { lat: 10.8505, lng: 76.2711, zoom: 7 },
  'Madhya Pradesh': { lat: 22.9734, lng: 78.6569, zoom: 6 },
  'Maharashtra': { lat: 19.7515, lng: 75.7139, zoom: 6 },
  'Manipur': { lat: 24.6637, lng: 93.9063, zoom: 8 },
  'Meghalaya': { lat: 25.4670, lng: 91.3662, zoom: 8 },
  'Mizoram': { lat: 23.1645, lng: 92.9376, zoom: 8 },
  'Nagaland': { lat: 26.1584, lng: 94.5624, zoom: 8 },
  'Odisha': { lat: 20.9517, lng: 85.0985, zoom: 7 },
  'Punjab': { lat: 31.1471, lng: 75.3412, zoom: 8 },
  'Rajasthan': { lat: 27.0238, lng: 74.2179, zoom: 6 },
  'Sikkim': { lat: 27.5330, lng: 88.5122, zoom: 9 },
  'Tamil Nadu': { lat: 11.1271, lng: 78.6569, zoom: 7 },
  'Telangana': { lat: 18.1124, lng: 79.0193, zoom: 7 },
  'Tripura': { lat: 23.9408, lng: 91.9882, zoom: 8 },
  'Uttar Pradesh': { lat: 26.8467, lng: 80.9462, zoom: 7 },
  'Uttarakhand': { lat: 30.0668, lng: 79.0193, zoom: 8 },
  'West Bengal': { lat: 22.9868, lng: 87.8550, zoom: 7 },
  'Andaman and Nicobar Islands': { lat: 11.7401, lng: 92.6586, zoom: 7 },
  'Chandigarh': { lat: 30.7333, lng: 76.7794, zoom: 12 },
  'Dadra and Nagar Haveli and Daman and Diu': { lat: 20.4283, lng: 72.8397, zoom: 10 },
  'Delhi': { lat: 28.7041, lng: 77.1025, zoom: 11 },
  'Jammu and Kashmir': { lat: 33.7782, lng: 76.5762, zoom: 7 },
  'Ladakh': { lat: 34.1526, lng: 77.5771, zoom: 7 },
  'Lakshadweep': { lat: 10.5667, lng: 72.6417, zoom: 9 },
  'Puducherry': { lat: 11.9416, lng: 79.8083, zoom: 11 },
};

// ── Major Disaster-Prone District / City Coordinates ──────────────────────────
export const DISTRICT_COORDINATES: Record<string, GeoLocation> = {
  // Uttar Pradesh
  'Varanasi': { lat: 25.3176, lng: 82.9739, zoom: 11 },
  'Lucknow': { lat: 26.8467, lng: 80.9462, zoom: 11 },
  'Kanpur': { lat: 26.4499, lng: 80.3319, zoom: 11 },
  'Kanpur Nagar': { lat: 26.4499, lng: 80.3319, zoom: 11 },
  'Prayagraj': { lat: 25.4358, lng: 81.8463, zoom: 11 },
  'Gorakhpur': { lat: 26.7606, lng: 83.3732, zoom: 11 },
  'Noida': { lat: 28.5355, lng: 77.3910, zoom: 12 },
  'Gautam Buddha Nagar': { lat: 28.4744, lng: 77.5040, zoom: 11 },
  'Ghaziabad': { lat: 28.6692, lng: 77.4538, zoom: 11 },
  'Agra': { lat: 27.1767, lng: 78.0081, zoom: 11 },
  'Meerut': { lat: 28.9845, lng: 77.7064, zoom: 11 },
  'Ayodhya': { lat: 26.7922, lng: 82.1998, zoom: 11 },
  'Bareilly': { lat: 28.3670, lng: 79.4304, zoom: 11 },
  'Aligarh': { lat: 27.8974, lng: 78.0880, zoom: 11 },
  'Moradabad': { lat: 28.8386, lng: 78.7733, zoom: 11 },
  'Jhansi': { lat: 25.4484, lng: 78.5685, zoom: 11 },

  // Delhi NCR
  'New Delhi': { lat: 28.6139, lng: 77.2090, zoom: 12 },
  'Central Delhi': { lat: 28.6450, lng: 77.2250, zoom: 12 },
  'North Delhi': { lat: 28.7100, lng: 77.1600, zoom: 12 },
  'South Delhi': { lat: 28.5400, lng: 77.2100, zoom: 12 },
  'East Delhi': { lat: 28.6300, lng: 77.2900, zoom: 12 },
  'West Delhi': { lat: 28.6500, lng: 77.1000, zoom: 12 },
  'Gurugram': { lat: 28.4595, lng: 77.0266, zoom: 11 },
  'Faridabad': { lat: 28.4089, lng: 77.3178, zoom: 11 },

  // Bihar
  'Patna': { lat: 25.5941, lng: 85.1376, zoom: 11 },
  'Gaya': { lat: 24.7955, lng: 85.0002, zoom: 11 },
  'Muzaffarpur': { lat: 26.1209, lng: 85.3647, zoom: 11 },
  'Bhagalpur': { lat: 25.2425, lng: 86.9842, zoom: 11 },
  'Darbhanga': { lat: 26.1542, lng: 85.8918, zoom: 11 },

  // Maharashtra
  'Mumbai': { lat: 19.0760, lng: 72.8777, zoom: 11 },
  'Mumbai Suburban': { lat: 19.1200, lng: 72.8500, zoom: 11 },
  'Pune': { lat: 18.5204, lng: 73.8567, zoom: 11 },
  'Nagpur': { lat: 21.1458, lng: 79.0882, zoom: 11 },
  'Thane': { lat: 19.2183, lng: 72.9781, zoom: 11 },
  'Nashik': { lat: 19.9975, lng: 73.7898, zoom: 11 },
  'Kolhapur': { lat: 16.7050, lng: 74.2433, zoom: 11 },

  // West Bengal
  'Kolkata': { lat: 22.5726, lng: 88.3639, zoom: 11 },
  'Howrah': { lat: 22.5958, lng: 88.2636, zoom: 11 },
  'Darjeeling': { lat: 27.0410, lng: 88.2663, zoom: 11 },
  'Siliguri': { lat: 26.7271, lng: 88.3953, zoom: 11 },

  // Tamil Nadu
  'Chennai': { lat: 13.0827, lng: 80.2707, zoom: 11 },
  'Coimbatore': { lat: 11.0168, lng: 76.9558, zoom: 11 },
  'Madurai': { lat: 9.9252, lng: 78.1198, zoom: 11 },

  // Karnataka
  'Bengaluru Urban': { lat: 12.9716, lng: 77.5946, zoom: 11 },
  'Bengaluru Rural': { lat: 13.2000, lng: 77.5000, zoom: 10 },
  'Mysuru': { lat: 12.2958, lng: 76.6394, zoom: 11 },
  'Mangaluru': { lat: 12.9141, lng: 74.8560, zoom: 11 },

  // Telangana
  'Hyderabad': { lat: 17.3850, lng: 78.4867, zoom: 11 },
  'Warangal': { lat: 17.9689, lng: 79.5941, zoom: 11 },

  // Gujarat
  'Ahmedabad': { lat: 23.0225, lng: 72.5714, zoom: 11 },
  'Surat': { lat: 21.1702, lng: 72.8311, zoom: 11 },
  'Vadodara': { lat: 22.3072, lng: 73.1812, zoom: 11 },
  'Rajkot': { lat: 22.3039, lng: 70.8022, zoom: 11 },

  // Rajasthan
  'Jaipur': { lat: 26.9124, lng: 75.7873, zoom: 11 },
  'Jodhpur': { lat: 26.2389, lng: 73.0243, zoom: 11 },
  'Udaipur': { lat: 24.5854, lng: 73.7125, zoom: 11 },

  // Odisha
  'Bhubaneswar': { lat: 20.2961, lng: 85.8245, zoom: 11 },
  'Cuttack': { lat: 20.4625, lng: 85.8828, zoom: 11 },
  'Puri': { lat: 19.8135, lng: 85.8312, zoom: 11 },

  // Assam
  'Kamrup Metropolitan': { lat: 26.1445, lng: 91.7362, zoom: 11 },
  'Guwahati': { lat: 26.1445, lng: 91.7362, zoom: 11 },
  'Dibrugarh': { lat: 27.4728, lng: 94.9120, zoom: 11 },

  // Uttarakhand
  'Dehradun': { lat: 30.3165, lng: 78.0322, zoom: 11 },
  'Haridwar': { lat: 29.9457, lng: 78.1642, zoom: 11 },
  'Nainital': { lat: 29.3919, lng: 79.4542, zoom: 11 },

  // Himachal Pradesh
  'Shimla': { lat: 31.1048, lng: 77.1734, zoom: 12 },
  'Kullu': { lat: 31.9579, lng: 77.1095, zoom: 11 },

  // Jammu & Kashmir
  'Srinagar': { lat: 34.0837, lng: 74.7973, zoom: 11 },
  'Jammu': { lat: 32.7266, lng: 74.8570, zoom: 11 },

  // Kerala
  'Thiruvananthapuram': { lat: 8.5241, lng: 76.9366, zoom: 11 },
  'Ernakulam': { lat: 9.9816, lng: 76.2999, zoom: 11 },
  'Wayanad': { lat: 11.6854, lng: 76.1320, zoom: 11 },
};

/**
 * Resolves the optimal geographic coordinates and zoom level for a given target.
 */
export function getCoordinatesForTarget(state?: string, district?: string): GeoLocation {
  if (district && DISTRICT_COORDINATES[district]) {
    return DISTRICT_COORDINATES[district];
  }
  if (state && STATE_COORDINATES[state]) {
    return STATE_COORDINATES[state];
  }
  // Default to national center of India
  return { lat: 20.5937, lng: 78.9629, zoom: 5 };
}
