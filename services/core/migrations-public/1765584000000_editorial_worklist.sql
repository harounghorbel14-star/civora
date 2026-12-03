-- Up Migration
-- Phase 5 (P5-D2; doc phase-5/07): the editors' screens read the work in progress. Until now the application role could
-- read published content only (views), and drafts only as the canonical JSON fixed for signing. These two functions are
-- its only way to drafts and reviews; the application checks the catalogue roles and the cell operator's institution
-- before calling them (P5-SEC1). The application role still reads no table.

-- The work in progress: every version that is not published or history (draft, in review, approved), with the
-- service's published version for context, the last review decision and its comment. Oldest submission first.
CREATE FUNCTION catalogue.editor_worklist(p_limit integer)
  RETURNS TABLE (service_id uuid, code text, slug text, category text, published_version integer, version integer, state text,
                 title jsonb, author uuid, created_at timestamptz, submitted_at timestamptz, approved_by uuid,
                 last_decision text, last_comment text, last_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, catalogue AS $$
  SELECT s.id, s.code, s.slug, s.category, s.published_version, v.version, v.state, v.title, v.author, v.created_at, v.submitted_at,
         v.approved_by, r.decision, r.comment, r.at
    FROM catalogue.service s
    JOIN catalogue.service_version v ON v.service_id = s.id AND v.state IN ('draft', 'in-review', 'approved')
    LEFT JOIN LATERAL (SELECT er.decision, er.comment, er.at FROM catalogue.editorial_review er
                        WHERE er.service_id = v.service_id AND er.version = v.version ORDER BY er.at DESC, er.id DESC LIMIT 1) r ON true
   ORDER BY CASE v.state WHEN 'approved' THEN 0 WHEN 'in-review' THEN 1 ELSE 2 END, coalesce(v.submitted_at, v.created_at), s.code, v.version
   LIMIT least(greatest(coalesce(p_limit, 100), 1), 500)
$$;

-- One version for the editors, in any state: its state and people, the draft as PUT takes it (to edit it again), and
-- the editorial log of that version. NULL when there is no such version.
CREATE FUNCTION catalogue.editor_version(p_service uuid, p_version integer) RETURNS jsonb
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, catalogue AS $$
  SELECT jsonb_build_object(
    'service_id', s.id, 'code', s.code, 'slug', s.slug, 'category', s.category, 'published_version', s.published_version,
    'version', v.version, 'state', v.state, 'author', v.author, 'created_at', v.created_at, 'submitted_at', v.submitted_at,
    'approved_by', v.approved_by, 'approved_at', v.approved_at, 'published_at', v.published_at,
    'latest_version', (SELECT max(x.version) FROM catalogue.service_version x WHERE x.service_id = s.id),
    'draft', jsonb_build_object(
      'title', v.title, 'summary', v.summary, 'institution', v.institution, 'online_url', v.online_url, 'processing_time', v.processing_time,
      'change_note', v.change_note, 'last_verified_on', v.last_verified_on,
      'requirements', coalesce((SELECT jsonb_agg(jsonb_build_object('kind', r.kind, 'position', r.position, 'text', r.text, 'amount_tnd', r.amount_tnd,
                                                                      'source_ids', to_jsonb(r.source_ids)) ORDER BY r.kind, r.position)
                                FROM catalogue.requirement r WHERE r.service_id = v.service_id AND r.version = v.version), '[]'::jsonb),
      'office_ids', coalesce((SELECT jsonb_agg(vo.office_id ORDER BY vo.office_id) FROM catalogue.version_office vo
                               WHERE vo.service_id = v.service_id AND vo.version = v.version), '[]'::jsonb)),
    'missing', to_jsonb(catalogue.completeness(s.id, v.version)),
    'reviews', coalesce((SELECT jsonb_agg(jsonb_build_object('decision', er.decision, 'reviewer', er.reviewer, 'comment', er.comment, 'at', er.at)
                                          ORDER BY er.at, er.id)
                          FROM catalogue.editorial_review er WHERE er.service_id = v.service_id AND er.version = v.version), '[]'::jsonb))
  FROM catalogue.service s JOIN catalogue.service_version v ON v.service_id = s.id
  WHERE s.id = p_service AND v.version = p_version
$$;

REVOKE ALL ON FUNCTION catalogue.editor_worklist(integer), catalogue.editor_version(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION catalogue.editor_worklist(integer), catalogue.editor_version(uuid, integer) TO civora_core_app;

-- Down Migration
DROP FUNCTION catalogue.editor_version(uuid, integer);
DROP FUNCTION catalogue.editor_worklist(integer);
