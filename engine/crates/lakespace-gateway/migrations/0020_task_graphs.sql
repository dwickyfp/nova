-- Predecessors are stable task IDs. The gateway validates the connected
-- component in its serializable DDL transaction before publishing a change.
ALTER TABLE nova_engine.engine_tasks
    ADD COLUMN after_ids uuid[] NOT NULL DEFAULT '{}',
    ADD COLUMN finalizer_of uuid REFERENCES nova_engine.engine_tasks(task_id),
    DROP CONSTRAINT engine_tasks_check3,
    ADD CONSTRAINT task_trigger_shape CHECK (
        CASE WHEN finalizer_of IS NOT NULL THEN cardinality(after_ids)=0 AND schedule_kind IS NULL
             WHEN cardinality(after_ids)>0 THEN schedule_kind IS NULL
             ELSE schedule_kind IS NOT NULL OR cardinality(when_stream_ids)>0 END
    );

CREATE INDEX engine_tasks_predecessors ON nova_engine.engine_tasks USING gin (after_ids);
CREATE INDEX engine_tasks_finalizers ON nova_engine.engine_tasks (finalizer_of) WHERE finalizer_of IS NOT NULL;

-- Snapshot one receipt per node when the root is enqueued. Earlier standalone
-- receipts keep NULL graph IDs. Waiting nodes remain pending across restarts.
ALTER TABLE nova_engine.engine_task_runs
    ADD COLUMN graph_run_id uuid REFERENCES nova_engine.engine_task_runs(run_id),
    ADD COLUMN graph_root_id uuid REFERENCES nova_engine.engine_tasks(task_id),
    ADD COLUMN required_tasks uuid[] NOT NULL DEFAULT '{}',
    ADD COLUMN is_finalizer boolean NOT NULL DEFAULT false,
    DROP CONSTRAINT engine_task_runs_trigger_check,
    ADD CONSTRAINT engine_task_runs_trigger_check CHECK (trigger IN ('execute','schedule','graph')),
    ADD CONSTRAINT engine_task_runs_graph_ids CHECK ((graph_run_id IS NULL) = (graph_root_id IS NULL));

CREATE UNIQUE INDEX engine_task_runs_graph_node ON nova_engine.engine_task_runs(graph_run_id,task_id)
    WHERE graph_run_id IS NOT NULL;
CREATE INDEX engine_task_runs_graph_open ON nova_engine.engine_task_runs(graph_root_id,scheduled_at)
    WHERE state IN ('pending','running');
