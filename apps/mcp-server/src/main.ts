import { listen } from "@commerce/service-kit";
import { buildApp } from "./app.js";

await listen(buildApp(), 8030);