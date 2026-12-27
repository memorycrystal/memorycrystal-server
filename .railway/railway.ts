// One private Memory Crystal per Railway project, as code. The one-click template sets the same values in Railway's own editor.
//   npm install railway && railway link && railway config plan && railway config apply
// Then add a public domain once: railway domain
import { defineRailway, github, project, service, volume } from "railway/iac";

export default defineRailway(() => {
  const data = volume("memory-data", {});
  const server = service("memory-crystal", {
    source: github(process.env.MEMORY_CRYSTAL_REPO ?? "memorycrystal/memorycrystal-server"),
    build: { builder: "DOCKERFILE", dockerfilePath: "Dockerfile" },
    healthcheck: "/health",
    healthcheckTimeout: 900, // the first start downloads the database program and installs the schema
    replicas: 1, // one database file, so never more than one
    deploy: { requiredMountPath: "/data", restartPolicyType: "ON_FAILURE", restartPolicyMaxRetries: 10 },
    volumeMounts: { "/data": { ...data, backupSchedules: ["DAILY"] } },
    env: {
      MEMORY_CRYSTAL_API_KEY: { generator: "${{secret(48)}}", description: "The key your AI apps send. Treat it like a password." },
      RAILWAY_DEPLOYMENT_DRAINING_SECONDS: "30",
    },
  });
  return project(process.env.MEMORY_CRYSTAL_PROJECT ?? "memory-crystal", { resources: [data, server] });
});
