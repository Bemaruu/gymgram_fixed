-- Permite al autor elegir si cada foto se muestra en modo "cover" (pantalla
-- completa, crop) o "contain" (se ve toda la foto con bordes).
-- Default 'cover' para preservar comportamiento histórico.

ALTER TABLE public.post_media
  ADD COLUMN IF NOT EXISTS fit_mode text NOT NULL DEFAULT 'cover'
  CHECK (fit_mode IN ('cover', 'contain'));

-- RPC get_ranked_feed ahora emite fit_mode en el array media.
CREATE OR REPLACE FUNCTION public.get_ranked_feed(
  p_user_id uuid,
  p_limit   int DEFAULT 30,
  p_offset  int DEFAULT 0
)
RETURNS TABLE (
  id             uuid,
  user_id        uuid,
  media_url      text,
  media_type     text,
  caption        text,
  likes_count    int,
  comments_count int,
  created_at     timestamptz,
  profiles       jsonb,
  media          jsonb
)
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  WITH viewer AS (
    SELECT fitness_goal, training_location
    FROM   profiles
    WHERE  id = p_user_id
  ),
  followed AS (
    SELECT following_id
    FROM   follows
    WHERE  follower_id = p_user_id
  ),
  candidate AS (
    SELECT p.id, p.user_id, p.media_url, p.media_type, p.caption,
           p.likes_count, p.comments_count, p.created_at
    FROM   posts p
    LEFT   JOIN followed f ON f.following_id = p.user_id
    JOIN   profiles pr      ON pr.id         = p.user_id
    WHERE  p.created_at > NOW() - INTERVAL '30 days'
       OR  f.following_id IS NOT NULL
       OR  COALESCE(pr.is_official, false)
  ),
  saves AS (
    SELECT post_id, COUNT(*)::int AS saves_count
    FROM   saved_posts
    WHERE  post_id IN (SELECT id FROM candidate)
    GROUP  BY post_id
  )
  SELECT
    c.id,
    c.user_id,
    c.media_url,
    c.media_type,
    c.caption,
    c.likes_count,
    c.comments_count,
    c.created_at,
    jsonb_build_object(
      'username', pr.username,
      'avatar_url', pr.avatar_url,
      'is_official', COALESCE(pr.is_official, false)
    ) AS profiles,
    COALESCE(
      (SELECT jsonb_agg(
                jsonb_build_object(
                  'media_url', pm.media_url,
                  'media_type', pm.media_type,
                  'fit_mode', COALESCE(pm.fit_mode, 'cover')
                )
                ORDER BY pm.position, pm.created_at)
       FROM post_media pm WHERE pm.post_id = c.id),
      jsonb_build_array(jsonb_build_object(
        'media_url', c.media_url,
        'media_type', c.media_type,
        'fit_mode', 'cover'
      ))
    ) AS media
  FROM   candidate c
  JOIN   profiles pr ON pr.id = c.user_id
  LEFT   JOIN saves    s ON s.post_id      = c.id
  LEFT   JOIN followed fo ON fo.following_id = c.user_id
  CROSS  JOIN viewer   v
  ORDER  BY (
    (c.likes_count * 1.0 + c.comments_count * 3.0 + COALESCE(s.saves_count, 0) * 5.0 + 1.0)
    * EXP(-0.693 * EXTRACT(EPOCH FROM (NOW() - c.created_at)) / 86400.0)
    * CASE WHEN fo.following_id IS NOT NULL THEN 2.0 ELSE 1.0 END
    * CASE WHEN pr.fitness_goal IS NOT NULL
                AND pr.fitness_goal = v.fitness_goal THEN 1.4 ELSE 1.0 END
    * CASE WHEN pr.training_location IS NOT NULL
                AND pr.training_location = v.training_location THEN 1.2 ELSE 1.0 END
    * CASE WHEN COALESCE(pr.is_official, false) THEN 25.0 ELSE 1.0 END
  ) DESC
  LIMIT  p_limit
  OFFSET p_offset;
$$;

GRANT EXECUTE ON FUNCTION public.get_ranked_feed(uuid, int, int) TO authenticated;
