import { swaggerUI } from "@hono/swagger-ui";
import { bookAccess } from "./middleware/book-access";
import { cors } from "./middleware/cors";
import admin from "./routes/admin";
import audio from "./routes/audio";
import auth from "./routes/auth";
import book from "./routes/book";
import builds from "./routes/builds";
import catalog, { internal as internalCatalog } from "./routes/catalog";
import cover from "./routes/cover";
import epub from "./routes/epub";
import {
	owner as generationJobs,
	internal as internalJobs,
	management as managedJobs,
} from "./routes/generation-jobs";
import health from "./routes/health";
import { internal as internalUploads, owner as ownerUploads } from "./routes/owner-uploads";
import readingProgress from "./routes/reading-progress";
import sections from "./routes/sections";
import sourceBooks, { internal as internalSourceBooks } from "./routes/source-books";
import { userUploads } from "./routes/user-uploads";
import type { Env } from "./types";
import { createOpenAPIApp } from "./utils/openapi-app";
import { errorResponse } from "./utils/response";

const app = createOpenAPIApp<{ Bindings: Env }>();

app.use("*", cors);
app.use("/api/v1/books/:author/:title/*", bookAccess);

app.route("/api/v1/auth", auth);
app.route("/api/v1/reading-progress", readingProgress);
app.route("/api/v1/uploads", userUploads);
app.route("/api/v1/health", health);
app.route("/api/v1/admin", admin);
app.route("/api/v1/admin/uploads", ownerUploads);
app.route("/api/v1/internal/uploads", internalUploads);
app.route("/api/v1/catalog", catalog);
app.route("/api/v1/internal/catalog", internalCatalog);
app.route("/api/v1/source-books", sourceBooks);
app.route("/api/v1/internal/source-books", internalSourceBooks);
app.route("/api/v1/generation-jobs", generationJobs);
app.route("/api/v1/admin/generation-jobs", managedJobs);
app.route("/api/v1/internal/generation-jobs", internalJobs);
app.route("/api/v1/books/:author/:title/builds", builds);
app.route("/api/v1/books/:author/:title/sections/:sequence", sections);
app.route("/api/v1/books/:author/:title/sections/:sequence/audio", audio);
app.route("/api/v1/books/:author/:title/cover", cover);
app.route("/api/v1/books/:author/:title/epub", epub);
app.route("/api/v1/books/:author/:title", book);

app.doc("/api/v1/openapi.json", {
	openapi: "3.1.0",
	info: {
		title: "openshelf API",
		version: "0.1.0",
		description:
			"Audiobook catalog + chapter/word/audio data served from R2. Schemas are auto-generated from Zod definitions in src/routes/*.ts.",
	},
	servers: [{ url: "/", description: "this worker" }],
});

app.get("/api/v1/docs", swaggerUI({ url: "/api/v1/openapi.json" }));

app.onError((err, c) => {
	console.error(err);
	return errorResponse("INTERNAL_ERROR", "An unexpected error occurred", 500);
});

app.notFound((c) => {
	return errorResponse("NOT_FOUND", `Not found: ${c.req.path}`, 404);
});

export default app;
