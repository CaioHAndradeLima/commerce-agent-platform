import { Navigate, Route, Routes } from "react-router-dom";
import { Shop } from "./pages/Shop";

export function App() {
  return (
    <Routes>
      <Route path="/" element={<Navigate to="/shop" replace />} />
      <Route path="/shop" element={<Shop persona="shopper" />} />
      <Route path="/associate" element={<Shop persona="associate" defaultStore="STORE-001" />} />
      <Route path="*" element={<Navigate to="/shop" replace />} />
    </Routes>
  );
}
