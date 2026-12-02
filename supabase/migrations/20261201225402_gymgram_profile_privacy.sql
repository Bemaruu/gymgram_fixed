-- Social screens use this explicit projection. The legacy keys remain NULL
-- so older clients can still select those columns during rollout.
CREATE OR REPLACE VIEW public.public_profiles
WITH (security_invoker = false, security_barrier = true) AS
SELECT p.id, p.username, p.full_name, p.avatar_url, p.bio,
       NULL::text AS fitness_goal,
       NULL::text AS training_location,
       NULL::text AS subscription_tier,
       p.created_at,
       p.is_official
FROM public.profiles AS p;

REVOKE ALL ON public.public_profiles FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.public_profiles TO authenticated, service_role;

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
REVOKE SELECT ON public.profiles FROM PUBLIC, anon;
DROP POLICY IF EXISTS "profiles: select any authenticated" ON public.profiles;
DROP POLICY IF EXISTS "profiles: select others public fields" ON public.profiles;
DROP POLICY IF EXISTS profiles_read_auth ON public.profiles;
DROP POLICY IF EXISTS "profiles: select own" ON public.profiles;
CREATE POLICY "profiles: select own" ON public.profiles
FOR SELECT TO authenticated
USING ((SELECT auth.uid()) = id);

-- Keep the discovery signal private. The old response field remains NULL.
CREATE OR REPLACE FUNCTION public.get_suggested_profiles(p_limit integer DEFAULT 20)
RETURNS TABLE (
  id uuid, username text, full_name text, avatar_url text, bio text,
  fitness_goal text, mutual_count integer
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  WITH me AS (SELECT auth.uid() AS uid),
  my_follows AS (
    SELECT following_id FROM public.follows WHERE follower_id = (SELECT uid FROM me)
  ),
  my_goal AS (
    SELECT p.fitness_goal FROM public.profiles AS p WHERE p.id = (SELECT uid FROM me)
  ),
  blocked AS (
    SELECT blocked_id AS uid FROM public.blocked_users WHERE blocker_id = (SELECT uid FROM me)
    UNION
    SELECT blocker_id AS uid FROM public.blocked_users WHERE blocked_id = (SELECT uid FROM me)
  ),
  friends_of_friends AS (
    SELECT f.following_id AS uid, count(*)::integer AS mutual_count
    FROM public.follows AS f
    WHERE f.follower_id IN (SELECT following_id FROM my_follows)
      AND f.following_id <> (SELECT uid FROM me)
      AND f.following_id NOT IN (SELECT following_id FROM my_follows)
      AND f.following_id NOT IN (SELECT uid FROM blocked)
    GROUP BY f.following_id
  ),
  combined AS (
    SELECT uid, mutual_count, 1 AS tier FROM friends_of_friends
    UNION ALL
    SELECT p.id, 0, 2
    FROM public.profiles AS p
    WHERE p.id <> (SELECT uid FROM me)
      AND p.fitness_goal = (SELECT fitness_goal FROM my_goal)
      AND p.id NOT IN (SELECT following_id FROM my_follows)
      AND p.id NOT IN (SELECT uid FROM blocked)
      AND p.id NOT IN (SELECT uid FROM friends_of_friends)
  )
  SELECT p.id, p.username, p.full_name, p.avatar_url, p.bio, NULL::text, c.mutual_count
  FROM combined AS c
  JOIN public.profiles AS p ON p.id = c.uid
  ORDER BY c.tier, c.mutual_count DESC, p.created_at DESC NULLS LAST
  LIMIT greatest(0, least(coalesce(p_limit, 20), 100));
$$;
REVOKE ALL ON FUNCTION public.get_suggested_profiles(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_suggested_profiles(integer) TO authenticated;
