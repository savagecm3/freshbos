/**
 * "Take a photo" for receipts on phones and tablets: opens the rear camera straight away
 * (`capture="environment"`). Renders nothing on devices without a touch screen, where the regular
 * file picker is enough.
 */
import { Camera } from "lucide-react";
import { useEffect, useState } from "react";
import { isTouchDevice } from "../lib/pwa";

export function CameraCaptureButton({
  onFile,
  disabled,
  label = "Take a photo",
}: {
  onFile: (file: File) => void;
  disabled?: boolean;
  label?: string;
}) {
  const [touch, setTouch] = useState(false);
  useEffect(() => setTouch(isTouchDevice()), []);
  if (!touch) return null;
  return (
    <label className={`btn primary camera-capture${disabled ? " disabled" : ""}`}>
      <Camera size={18} /> {label}
      <input
        type="file"
        accept="image/*"
        capture="environment"
        disabled={disabled}
        style={{ display: "none" }}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) onFile(file);
        }}
      />
    </label>
  );
}
