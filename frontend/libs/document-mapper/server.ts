import { dirname, resolve } from "node:path";
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
} from "vscode-jsonrpc/node";
import { generateModels, readSchemas } from "./types.ts";

const projects = new Map<string, ReturnType<typeof readSchemas>>();
const connection = createMessageConnection(
  new StreamMessageReader(process.stdin),
  new StreamMessageWriter(process.stdout),
);
connection.onRequest("initialize", () => ({
  positionEncoding: "utf-16",
  diagnosticSource: "document-mapper",
}));
connection.onRequest(
  "openProject",
  ({
    projectHandle,
    configFileName,
    options,
  }: {
    projectHandle: string;
    configFileName: string;
    options?: { schemaDirectories?: string[] };
  }) => {
    const directories = options?.schemaDirectories;
    if (
      !Array.isArray(directories) ||
      !directories.length ||
      directories.some((directory) => typeof directory !== "string")
    ) {
      throw new Error("document-mapper requires schemaDirectories relative to the project config");
    }
    const schemas = readSchemas(
      directories.map((directory) => resolve(dirname(configFileName), directory)),
    );
    projects.set(projectHandle, schemas);
    return { watchedFiles: schemas.watchedFiles, configIdentity: schemas.configIdentity };
  },
);
connection.onRequest("closeProject", ({ projectHandle }: { projectHandle: string }) => {
  projects.delete(projectHandle);
  return null;
});
connection.onRequest(
  "transform",
  async ({
    content,
    fileName,
    projectHandle,
  }: {
    content: string;
    fileName: string;
    projectHandle: string;
  }) => {
    // TypeScript 7.1 rejects .d.ts as a virtual Content Mapper extension.
    const extension = ".ts";
    try {
      const project = projects.get(projectHandle);
      if (!project) throw new Error("Unknown document-mapper project");
      return { extension, text: await generateModels(content, fileName, project), diagnostics: [] };
    } catch (error) {
      return {
        extension,
        text: "export {};",
        diagnostics: [
          {
            start: 0,
            length: 1,
            code: 1,
            messageText: error instanceof Error ? error.message : String(error),
          },
        ],
      };
    }
  },
);
connection.listen();
