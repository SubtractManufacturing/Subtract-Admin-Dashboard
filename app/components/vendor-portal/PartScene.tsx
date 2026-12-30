import { formatMeshBoundingBoxInches } from "~/lib/job-board/mesh-size";
/* eslint-disable react/no-unknown-property */
import { useEffect, useRef, useState } from "react";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { toCreasedNormals } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { PMREMGenerator, PerspectiveCamera, Vector3 } from "three";
import { Canvas, useThree } from "@react-three/fiber";
import { OrbitControls } from "@react-three/drei/core/OrbitControls";
import type { OrbitControls as Controls } from "three-stdlib";
import type { BufferGeometry } from "three";
import {
  Minus,
  Plus,
  RotateCcw,
  RotateCw,
  Focus,
  ChevronUp,
  ChevronDown,
} from "lucide-react";
import { Button } from "~/components/ui/button";
import { loadMesh } from "~/components/shared/mesh-loader";
import type { MeshFormat } from "~/lib/vendor-portal/types";

function Studio({ onLost }: { onLost?: () => void }) {
  const { camera, scene, gl, size, invalidate } = useThree();
  useEffect(() => {
    const room = new RoomEnvironment();
    const generator = new PMREMGenerator(gl);
    const map = generator.fromScene(room, 0.04);
    scene.environmentIntensity = 0.32;
    scene.environment = map.texture;
    room.dispose();
    generator.dispose();
    invalidate();
    return () => {
      scene.environment = null;
      map.dispose();
    };
  }, [scene, gl, invalidate]);
  useEffect(() => {
    if (!onLost) return;
    const canvas = gl.domElement;
    canvas.addEventListener("webglcontextlost", onLost);
    return () => canvas.removeEventListener("webglcontextlost", onLost);
  }, [gl, onLost]);
  useEffect(() => {
    if (camera instanceof PerspectiveCamera) {
      camera.fov =
        (2 * Math.atan(0.3 * Math.max(1, size.height / size.width)) * 180) /
        Math.PI;
      camera.updateProjectionMatrix();
      invalidate();
    }
  }, [camera, size, invalidate]);
  return null;
}

function supported() {
  if (typeof WebGL2RenderingContext === "undefined") return false;
  const gl = document.createElement("canvas").getContext("webgl2");
  gl?.getExtension("WEBGL_lose_context")?.loseContext();
  return !!gl;
}

export default function PartScene({
  url,
  format,
  material,
  onError,
}: {
  url: string;
  format: MeshFormat;
  material: string | null;
  /** Also called when the browser drops the 3D context. */
  onError?: () => void;
}) {
  const [webgl] = useState(supported);
  const controls = useRef<Controls>(null);
  const [loaded, setLoaded] = useState<{
    url: string;
    dimensions?: string;
    geometry: BufferGeometry | null;
  }>();
  useEffect(() => {
    if (!webgl) return;
    const controller = new AbortController();
    let geometry: BufferGeometry | undefined;
    controls.current?.reset();
    async function load() {
      geometry = await loadMesh(url, controller.signal, format);
      geometry.computeBoundingBox();
      const size = geometry.boundingBox!.getSize(new Vector3());
      // Same millimetre convention as the Discord job board. OBJ is unitless.
      const dimensions =
        format !== "obj" && size.toArray().every((n) => n > 0)
          ? formatMeshBoundingBoxInches(size)
          : undefined;
      if (format === "stl") geometry = toCreasedNormals(geometry, Math.PI / 6);
      geometry.center();
      geometry.computeBoundingSphere();
      const radius = geometry.boundingSphere!.radius;
      if (!(radius > 0 && Number.isFinite(radius))) throw Error();
      geometry.scale(1 / radius, 1 / radius, 1 / radius);
      setLoaded({ url, geometry, dimensions });
    }
    load().catch(() => {
      if (!controller.signal.aborted) setLoaded({ url, geometry: null });
    });
    return () => {
      controller.abort();
      geometry?.dispose();
    };
  }, [url, webgl, format]);
  const failed = !webgl || loaded?.geometry === null;
  useEffect(() => {
    if (failed) onError?.();
  }, [failed, onError]);
  if (!webgl)
    return (
      <p role="status">
        3D requires WebGL 2. Use the part files on this device.
      </p>
    );
  const geometry = loaded?.url === url ? loaded.geometry : undefined;
  const color = material?.includes("bronze")
    ? "#c7934a"
    : /nylon|ASA/.test(material ?? "")
      ? "#607a9c"
      : "#a9bfd4";
  const commands: [string, typeof Plus, (c: Controls) => void][] = [
    [
      "Rotate left",
      RotateCcw,
      (c) => c.setAzimuthalAngle(c.getAzimuthalAngle() - 0.45),
    ],
    [
      "Rotate right",
      RotateCw,
      (c) => c.setAzimuthalAngle(c.getAzimuthalAngle() + 0.45),
    ],
    ["Tilt up", ChevronUp, (c) => c.setPolarAngle(c.getPolarAngle() - 0.35)],
    [
      "Tilt down",
      ChevronDown,
      (c) => c.setPolarAngle(c.getPolarAngle() + 0.35),
    ],
    ["Zoom out", Minus, (c) => c.dollyOut(0.8)],
    ["Zoom in", Plus, (c) => c.dollyIn(0.8)],
    ["Reset view", Focus, (c) => c.reset()],
  ];
  return (
    <>
      <div className="absolute inset-x-0 top-0 bottom-14">
        <Canvas
          frameloop="demand"
          dpr={[1, 2]}
          camera={{ position: [2.1, 2.3, 3.2], fov: 33, near: 0.01, far: 50 }}
          gl={{ antialias: true, alpha: true }}
        >
          <Studio onLost={onError} />
          <directionalLight position={[-3, 5, 4]} intensity={2.25} />
          <directionalLight position={[3, 2, -3]} intensity={0.9} />
          {geometry && (
            <mesh geometry={geometry}>
              <meshStandardMaterial
                color={color}
                roughness={0.28}
                metalness={0.42}
              />
            </mesh>
          )}
          <OrbitControls
            ref={controls}
            enableDamping={false}
            enablePan={false}
            minDistance={1.2}
            maxDistance={9}
          />
        </Canvas>
      </div>
      {loaded?.dimensions && (
        <span className="absolute top-2 text-sm">
          Approx. {loaded.dimensions}
        </span>
      )}
      {!geometry ? (
        <p role="status">
          {geometry === null
            ? "Couldn’t open this model. Try the part files."
            : "Loading model…"}
        </p>
      ) : (
        <div className="model-tools">
          {commands.map(([label, Icon, run]) => (
            <Button
              key={label}
              size="icon"
              variant="ghost"
              title={label}
              aria-label={label}
              onClick={() => {
                const c = controls.current;
                if (c) {
                  run(c);
                  c.update();
                }
              }}
            >
              <Icon size={18} />
            </Button>
          ))}
        </div>
      )}
    </>
  );
}
