import { registerStore } from "../registry.js";
import { ARTIFACT_STORE } from "./artifact-store.js";
import { createDynamoArtifactStore } from "./artifact-store.dynamodb.js";
import { createPostgresArtifactStore } from "./artifact-store.postgres.js";

export * from "./artifact-store.js";
export { createPostgresArtifactStore } from "./artifact-store.postgres.js";

registerStore(ARTIFACT_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("ArtifactStore on postgres needs the database client.");
    return createPostgresArtifactStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("ArtifactStore on dynamodb needs the DynamoDB handle.");
    return createDynamoArtifactStore(dynamodb);
  },
});
