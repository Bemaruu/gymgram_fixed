-- Clients may read their own generated plan. Only the service writes it.
REVOKE ALL ON public.nutrition_plans FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.nutrition_plans TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.nutrition_plans TO service_role;
DROP POLICY IF EXISTS nutrition_plans_insert_own ON public.nutrition_plans;
DROP POLICY IF EXISTS nutrition_plans_update_own ON public.nutrition_plans;
DROP POLICY IF EXISTS nutrition_plans_delete_own ON public.nutrition_plans;
DROP POLICY IF EXISTS nutrition_plans_select_own ON public.nutrition_plans;
CREATE POLICY nutrition_plans_select_own ON public.nutrition_plans
FOR SELECT TO authenticated USING ((SELECT auth.uid()) = user_id);

-- The primary key arbitrates across Edge workers. The lease also recovers
-- if the worker times out before releasing it.
CREATE TABLE public.nutrition_generation_leases (
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  week_index integer NOT NULL,
  token uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, week_index)
);
ALTER TABLE public.nutrition_generation_leases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.nutrition_generation_leases FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.nutrition_generation_leases TO service_role;

CREATE FUNCTION public.claim_nutrition_generation(
  p_user_id uuid, p_week_index integer, p_token uuid
) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = ''
AS $$
  WITH claimed AS (
    INSERT INTO public.nutrition_generation_leases AS lease
      (user_id, week_index, token, expires_at)
    VALUES (p_user_id, p_week_index, p_token, clock_timestamp() + interval '10 minutes')
    ON CONFLICT (user_id, week_index) DO UPDATE
    SET token = EXCLUDED.token, expires_at = EXCLUDED.expires_at
    WHERE lease.expires_at <= clock_timestamp()
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM claimed);
$$;
REVOKE ALL ON FUNCTION public.claim_nutrition_generation(uuid, integer, uuid)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_nutrition_generation(uuid, integer, uuid)
TO service_role;

-- A swap is an owner's choice of an item already present in the same plan.
-- It never changes a generated meal or its nutritional values.
CREATE TABLE public.nutrition_plan_swaps (
  user_id uuid NOT NULL,
  week_index integer NOT NULL,
  plan_revision timestamptz NOT NULL,
  day_index smallint NOT NULL CHECK (day_index BETWEEN 0 AND 6),
  item_index smallint NOT NULL CHECK (item_index BETWEEN 0 AND 23),
  source_day_index smallint NOT NULL CHECK (source_day_index BETWEEN 0 AND 6),
  source_item_index smallint NOT NULL CHECK (source_item_index BETWEEN 0 AND 23),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (day_index <> source_day_index),
  PRIMARY KEY (user_id, week_index, plan_revision, day_index, item_index),
  FOREIGN KEY (user_id, week_index)
    REFERENCES public.nutrition_plans(user_id, week_index) ON DELETE CASCADE
);
ALTER TABLE public.nutrition_plan_swaps ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.nutrition_plan_swaps FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.nutrition_plan_swaps TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.nutrition_plan_swaps TO service_role;

CREATE POLICY nutrition_plan_swaps_read_own ON public.nutrition_plan_swaps
FOR SELECT TO authenticated USING ((SELECT auth.uid()) = user_id);

CREATE POLICY nutrition_plan_swaps_insert_current ON public.nutrition_plan_swaps
FOR INSERT TO authenticated WITH CHECK (
  (SELECT auth.uid()) = user_id AND EXISTS (
    SELECT 1 FROM public.nutrition_plans AS plan
    WHERE plan.user_id = nutrition_plan_swaps.user_id
      AND plan.week_index = nutrition_plan_swaps.week_index
      AND plan.updated_at = nutrition_plan_swaps.plan_revision
  )
);

CREATE POLICY nutrition_plan_swaps_update_current ON public.nutrition_plan_swaps
FOR UPDATE TO authenticated USING ((SELECT auth.uid()) = user_id)
WITH CHECK (
  (SELECT auth.uid()) = user_id AND EXISTS (
    SELECT 1 FROM public.nutrition_plans AS plan
    WHERE plan.user_id = nutrition_plan_swaps.user_id
      AND plan.week_index = nutrition_plan_swaps.week_index
      AND plan.updated_at = nutrition_plan_swaps.plan_revision
  )
);

NOTIFY pgrst, 'reload schema';
