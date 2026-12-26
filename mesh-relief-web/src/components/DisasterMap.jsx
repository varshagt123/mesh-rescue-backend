
import {
  MapContainer,
  TileLayer,
  Marker,
  Popup,
  useMap
} from "react-leaflet";

import MarkerClusterGroup from "react-leaflet-cluster";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { useEffect } from "react";

function DisasterMap({ alerts = [] }) {

  const isValidCoordinates = (alert) => {
    if (
      alert.lat == null ||
      alert.lng == null ||
      alert.lat === "" ||
      alert.lng === ""
    ) {
      return false;
    }

    const lat = Number(alert.lat);
    const lng = Number(alert.lng);

    return (
      Number.isFinite(lat) &&
      Number.isFinite(lng) &&
      lat >= -90 && lat <= 90 &&
      lng >= -180 && lng <= 180 &&
      !(lat === 0 && lng === 0)
    );
  };

  const validAlerts = alerts.filter(isValidCoordinates);

  console.log("TOTAL SOS ALERTS:", alerts.length);
  console.log("VALID GPS ALERTS:", validAlerts.length);

  const getColor = (priority) => {
    switch (priority?.toLowerCase()) {
      case "critical":
        return "#8B0000";
      case "high":
        return "#FF0000";
      case "medium":
        return "#FFA500";
      case "low":
        return "#008000";
      default:
        return "#0000FF";
    }
  };

  const createAlertIcon = (priority) => {
    const color = getColor(priority);

    return L.divIcon({
      className: "sos-map-marker",
      html: `
        <div style="
          width: 18px;
          height: 18px;
          background: ${color};
          border: 3px solid white;
          border-radius: 50%;
          box-shadow: 0 1px 5px rgba(0,0,0,0.6);
        "></div>
      `,
      iconSize: [24, 24],
      iconAnchor: [12, 12]
    });
  };

  const MapUpdater = () => {
    const map = useMap();

    useEffect(() => {
      if (validAlerts.length === 0) return;

      const priorityOrder = {
        critical: 4,
        high: 3,
        medium: 2,
        low: 1
      };

      const latestAlert = [...validAlerts].sort((a, b) => {
        const priorityDifference =
          (priorityOrder[b.priority?.toLowerCase()] || 0) -
          (priorityOrder[a.priority?.toLowerCase()] || 0);

        if (priorityDifference !== 0) {
          return priorityDifference;
        }

        return (
          new Date(b.timestamp).getTime() -
          new Date(a.timestamp).getTime()
        );
      })[0];

      map.setView(
        [Number(latestAlert.lat), Number(latestAlert.lng)],
        14
      );
    }, [map, alerts]);

    return null;
  };

  return (
    <div className="map-container">
      <MapContainer
        center={[16.3067, 80.4365]}
        zoom={12}
        style={{ height: "450px", width: "100%" }}
      >
        <MapUpdater />

        <TileLayer
          attribution='&copy; <a href="https://www.openstreetmap.org/">OpenStreetMap</a>'
          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        />

       <>
          {validAlerts.map((alert) => (
            <Marker
              key={alert.id}
              position={[
                Number(alert.lat),
                Number(alert.lng)
              ]}
              icon={createAlertIcon(alert.priority)}
            >
              <Popup>
                <strong>{alert.name}</strong>
                <br />
                Alert ID: {alert.id}
                <br />
                Priority: {alert.priority}
                <br />
                Status: {alert.status}
                <br />
                Location: {alert.location}
                <br />
                Latitude: {alert.lat}
                <br />
                Longitude: {alert.lng}
              </Popup>
            </Marker>
          ))}
      </>
      </MapContainer>
    </div>
  );
}

export default DisasterMap;
