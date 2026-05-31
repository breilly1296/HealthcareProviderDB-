import { Prisma } from '@prisma/client';
import prisma from '../lib/prisma';
import { getProviderDisplayName } from './providerService';
import { getPaginationValues } from './utils';

// ============================================================================
// Helper Functions
// ============================================================================

/** Fields that can be queried for distinct values */
type DistinctableField = 'carrier' | 'planVariant' | 'issuerName' | 'planType' | 'sourceHealthSystem';

/** Options for filtering distinct field queries */
interface DistinctFieldOptions {
  state?: string;
  carrier?: string;
  issuerName?: string;
  sourceHealthSystem?: string;
}

/**
 * Generic helper to get distinct values for a field with optional filters.
 * Consolidates the repeated pattern used by getCarriers, getPlanVariants, etc.
 */
async function getDistinctField(
  field: DistinctableField,
  options: DistinctFieldOptions = {}
): Promise<string[]> {
  const { state, carrier, issuerName, sourceHealthSystem } = options;

  // Build where clause - field must not be null
  const where: Prisma.InsurancePlanWhereInput = {
    [field]: { not: null },
  };

  // Apply optional filters
  if (state) {
    where.state = state.toUpperCase();
  }

  if (carrier) {
    where.carrier = { contains: carrier, mode: 'insensitive' };
  }

  if (issuerName) {
    where.issuerName = { contains: issuerName, mode: 'insensitive' };
  }

  if (sourceHealthSystem) {
    where.sourceHealthSystem = { contains: sourceHealthSystem, mode: 'insensitive' };
  }

  // Query with distinct on the specified field
  const plans = await prisma.insurancePlan.findMany({
    where,
    select: { [field]: true },
    distinct: [field],
    orderBy: { [field]: 'asc' },
  });

  // Filter out nulls and return as string array
  return plans
    .map(p => (p as Record<string, unknown>)[field] as string | null)
    .filter((value): value is string => value !== null);
}

// ============================================================================
// Types
// ============================================================================

export interface PlanSearchParams {
  issuerName?: string;
  carrier?: string;
  planType?: string;
  planVariant?: string;
  search?: string;
  state?: string;
  sourceHealthSystem?: string;
  page?: number;
  limit?: number;
}

export interface PlanSearchResult {
  plans: Awaited<ReturnType<typeof prisma.insurancePlan.findMany>>;
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

/**
 * Search insurance plans with filters and pagination
 */
export async function searchPlans(params: PlanSearchParams): Promise<PlanSearchResult> {
  const {
    issuerName,
    carrier,
    planType,
    planVariant,
    search,
    state,
    sourceHealthSystem,
  } = params;
  const { take, skip, page } = getPaginationValues(params.page, params.limit);

  const where: Prisma.InsurancePlanWhereInput = {
    ...(issuerName && { issuerName: { contains: issuerName, mode: 'insensitive' as const } }),
    ...(carrier && { carrier: { contains: carrier, mode: 'insensitive' as const } }),
    ...(planType && { planType: { contains: planType, mode: 'insensitive' as const } }),
    ...(planVariant && { planVariant: { contains: planVariant, mode: 'insensitive' as const } }),
    ...(state && { state: state.toUpperCase() }),
    ...(sourceHealthSystem && { sourceHealthSystem: { contains: sourceHealthSystem, mode: 'insensitive' as const } }),
  };

  // Add search filter (searches across carrier, issuerName, planName, rawName)
  if (search) {
    where.OR = [
      { carrier: { contains: search, mode: 'insensitive' } },
      { issuerName: { contains: search, mode: 'insensitive' } },
      { planName: { contains: search, mode: 'insensitive' } },
      { rawName: { contains: search, mode: 'insensitive' } },
      { planId: { contains: search, mode: 'insensitive' } },
    ];
  }

  const [plans, total] = await Promise.all([
    prisma.insurancePlan.findMany({
      where,
      take,
      skip,
      orderBy: [{ carrier: 'asc' }, { planName: 'asc' }],
    }),
    prisma.insurancePlan.count({ where }),
  ]);

  return { plans, total, page, limit: take, totalPages: Math.ceil(total / take) };
}

/**
 * Get plan by planId
 */
export async function getPlanByPlanId(planId: string) {
  const plan = await prisma.insurancePlan.findUnique({
    where: { planId },
    include: {
      _count: {
        select: {
          providerAcceptances: true,
        },
      },
    },
  });

  if (!plan) return null;

  return {
    ...plan,
    // Use stored providerCount, fallback to _count if not set
    providerCount: plan.providerCount || plan._count.providerAcceptances,
  };
}

/**
 * Get all unique carriers
 */
export async function getCarriers(options: {
  state?: string;
  sourceHealthSystem?: string;
} = {}): Promise<string[]> {
  return getDistinctField('carrier', options);
}

/**
 * Get all unique plan variants
 */
export async function getPlanVariants(options: {
  state?: string;
  carrier?: string;
} = {}): Promise<string[]> {
  return getDistinctField('planVariant', options);
}

/**
 * Get all unique source health systems
 */
export async function getSourceHealthSystems(): Promise<string[]> {
  return getDistinctField('sourceHealthSystem');
}

/**
 * Get all unique issuers
 */
export async function getIssuers(options: {
  state?: string;
} = {}): Promise<string[]> {
  return getDistinctField('issuerName', options);
}

/**
 * Get plan types available
 */
export async function getPlanTypes(options: {
  state?: string;
  issuerName?: string;
} = {}): Promise<string[]> {
  return getDistinctField('planType', options);
}

/**
 * Get plans grouped by carrier for dropdown display
 */
export interface GroupedPlansResult {
  carriers: {
    carrier: string;
    plans: {
      planId: string;
      planName: string | null;
      planType: string | null;
    }[];
  }[];
  totalPlans: number;
}

export async function getGroupedPlans(options: {
  search?: string;
  state?: string;
} = {}): Promise<GroupedPlansResult> {
  const { search, state } = options;

  const where: Prisma.InsurancePlanWhereInput = {
    carrier: { not: null },
  };

  if (state) {
    where.state = state.toUpperCase();
  }

  if (search) {
    where.OR = [
      { carrier: { contains: search, mode: 'insensitive' } },
      { planName: { contains: search, mode: 'insensitive' } },
      { rawName: { contains: search, mode: 'insensitive' } },
    ];
  }

  const plans = await prisma.insurancePlan.findMany({
    where,
    select: {
      planId: true,
      planName: true,
      planType: true,
      carrier: true,
    },
    orderBy: [{ carrier: 'asc' }, { planName: 'asc' }],
  });

  // Group plans by carrier
  const carrierMap = new Map<string, { planId: string; planName: string | null; planType: string | null }[]>();

  for (const plan of plans) {
    if (!plan.carrier) continue;

    const existing = carrierMap.get(plan.carrier) || [];
    existing.push({
      planId: plan.planId,
      planName: plan.planName,
      planType: plan.planType,
    });
    carrierMap.set(plan.carrier, existing);
  }

  const carriers = Array.from(carrierMap.entries()).map(([carrier, carrierPlans]) => ({
    carrier,
    plans: carrierPlans,
  }));

  return {
    carriers,
    totalPlans: plans.length,
  };
}

/**
 * Get providers who accept a specific plan
 */
export async function getProvidersForPlan(
  planId: string,
  options: { page?: number; limit?: number } = {}
) {
  const { take, skip, page } = getPaginationValues(options.page, options.limit);

  // Verify plan exists
  const plan = await prisma.insurancePlan.findUnique({
    where: { planId },
    select: { planId: true },
  });

  if (!plan) {
    return null;
  }

  const where: Prisma.ProviderPlanAcceptanceWhereInput = {
    planId: planId,
    acceptanceStatus: 'ACCEPTED',
    provider: { isNot: null },
  };

  const [acceptances, total] = await Promise.all([
    prisma.providerPlanAcceptance.findMany({
      where,
      take,
      skip,
      orderBy: { confidenceScore: 'desc' },
      include: {
        provider: {
          select: {
            npi: true,
            firstName: true,
            lastName: true,
            organizationName: true,
            entityType: true,
            primarySpecialty: true,
            primaryTaxonomyCode: true,
            specialtyCategory: true,
            credential: true,
            // Explicit status column; the route layer maps it to npiStatus.
            // Honours reactivation, unlike the old truthy deactivation_date. (SCHEMA-9)
            npiStatus: true,
            practiceLocations: {
              where: { addressType: 'practice' },
              take: 1,
              select: {
                addressLine1: true,
                addressLine2: true,
                city: true,
                state: true,
                zipCode: true,
                phone: true,
              },
            },
          },
        },
        location: {
          select: {
            id: true,
            addressLine1: true,
            addressLine2: true,
            city: true,
            state: true,
            zipCode: true,
            phone: true,
          },
        },
      },
    }),
    prisma.providerPlanAcceptance.count({ where }),
  ]);

  const providers = acceptances
    .filter(a => a.provider)
    .map(a => {
      const prov = a.provider!;
      // Prefer the acceptance-specific location when the row carries one
      // (locationId set by the import pipeline) — that's the address where
      // this provider actually accepts THIS plan. Fall back to the
      // provider's primary practice location for older rows that pre-date
      // the locationId column.
      const fallback = prov.practiceLocations?.[0];
      const addrSource = a.location ?? fallback ?? null;
      return {
        npi: prov.npi,
        firstName: prov.firstName,
        lastName: prov.lastName,
        organizationName: prov.organizationName,
        entityType: prov.entityType,
        credential: prov.credential,
        specialty: prov.primarySpecialty,
        primaryTaxonomyCode: prov.primaryTaxonomyCode,
        specialtyCategory: prov.specialtyCategory,
        npiStatus: prov.npiStatus,
        addressLine1: addrSource?.addressLine1 ?? null,
        addressLine2: addrSource?.addressLine2 ?? null,
        city: addrSource?.city ?? null,
        state: addrSource?.state ?? null,
        zipCode: addrSource?.zipCode ?? null,
        phone: addrSource?.phone ?? null,
        displayName: getProviderDisplayName(prov),
        confidenceScore: a.confidenceScore,
        lastVerified: a.lastVerified,
        verificationCount: a.verificationCount,
        locationId: a.locationId,
        location: a.location,
      };
    });

  return {
    providers,
    total,
    page,
    limit: take,
    totalPages: Math.ceil(total / take),
  };
}
