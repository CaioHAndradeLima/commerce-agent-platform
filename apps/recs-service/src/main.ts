import { listen } from "@commerce/service-kit";
import { buildApp } from "./app.js";

await listen(await buildApp(), 8011);
