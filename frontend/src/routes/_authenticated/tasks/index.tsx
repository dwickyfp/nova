import { createFileRoute } from "@tanstack/react-router";
import { TaskList } from "@/features/task-orchestration";

export const Route = createFileRoute("/_authenticated/tasks/")({
  component: TaskList,
});
