/**
 * Editor registrations, owned by `16-studio-artifact-editors`. Each editor
 * module calls `registerArtifactEditor` from `../editor-registry`; import it
 * here so the shell loads every editor through this one entry.
 */
import "./sheet";
import "./doc";
import "./slides";
import "./canvas";
import "./whiteboard";
import "./chart";
