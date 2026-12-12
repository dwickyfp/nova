/**
 * `GET /api/v1/explorer/catalogs` as the backend's `CatalogsResponse` returns
 * it for ACCOUNTADMIN on a LakeSpace engine with the lake catalog and one
 * internal catalog (UI QA 2026-12-11, D3). There is no `default_catalog`.
 */
export const explorerCatalogsForAccountAdmin = {
  catalogs: [
    {
      name: 'lake', type: 'Internal', comment: null, databases: ['sales'],
      managed: false, source: null, sync_status: null, last_sync_at: null,
      source_type: 'internal', source_label: 'LakeSpace',
      object_groups: ['tables', 'views', 'functions', 'pipes', 'stages', 'tasks', 'streams'],
      sign_in_method: null,
    },
    {
      name: 'recheck_1210', type: 'Internal', comment: null, databases: ['copy', 'demo'],
      managed: true, source: 'console', sync_status: null, last_sync_at: null,
      source_type: 'internal', source_label: 'LakeSpace',
      object_groups: ['tables', 'views', 'functions', 'pipes', 'stages', 'tasks', 'streams'],
      sign_in_method: null,
    },
  ],
}
