import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
} from "vscode-jsonrpc/node";
import { generateDocuments, readSchemas } from "./types.mjs";

const projects = new Map();
const connection = createMessageConnection(
  new StreamMessageReader(process.stdin),
  new StreamMessageWriter(process.stdout),
);
connection.onRequest("initialize", () => ({
  positionEncoding: "utf-16",
  diagnosticSource: "document-mapper",
}));
connection.onRequest("openProject", ({ projectHandle }) => {
  const schemas = readSchemas();
  projects.set(projectHandle, schemas);
  return { watchedFiles: schemas.watchedFiles, configIdentity: schemas.configIdentity };
});
connection.onRequest("closeProject", ({ projectHandle }) => {
  projects.delete(projectHandle);
  return null;
});
connection.onRequest("transform", async ({ content, fileName, projectHandle }) => {
  try {
    const text = await generateDocuments(content, fileName, projects.get(projectHandle));
    return { extension: ".ts", text };
  } catch (error) {
    return {
      extension: ".ts",
      text: "export {};",
      diagnostics: [{ start: 0, length: 1, code: 1, messageText: error.message }],
    };
  }
});
connection.listen();
