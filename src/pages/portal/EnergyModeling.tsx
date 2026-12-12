import React, { useCallback, useState, useEffect } from 'react';
import { Navigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Zap } from 'lucide-react';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useAuth } from '@/contexts/AuthContext';
import { useLanguage } from '@/contexts/LanguageContext';
import { supabase } from '@/integrations/supabase/client';
import PlanWorkspace, { type PlanSection } from '@/components/portal/energy/PlanWorkspace';
import SavingsTab from '@/components/portal/energy/SavingsTab';
import HomeSelector from '@/components/portal/energy/HomeSelector';
import ComfortSchedulesTab from '@/components/portal/energy/ComfortSchedulesTab';
import HomeTimeZoneProvider from '@/components/portal/energy/HomeTimeZoneContext';
import SetupRecords from '@/components/portal/energy/SetupRecords';
import PlanningLog from '@/components/portal/energy/PlanningLog';
import { Button } from '@/components/ui/button';
import { useSubscription } from '@/hooks/use-subscription';
import SubscriptionRequiredAlert from '@/components/portal/SubscriptionRequiredAlert';

interface EnergyModelingProps {
  customerId?: string;
  isStaffView?: boolean;
}

type EnergyTab = 'savings' | 'plan' | 'devices' | 'comfort' | 'setup' | 'log';
/** Everything the planner needs to be told: what it controls, how the house behaves, what was billed, what changed. */
type SetupSection = Exclude<PlanSection, 'plan'> | 'data' | 'changes';

const ENERGY_TABS = new Set<EnergyTab>(['savings', 'plan', 'devices', 'comfort', 'setup', 'log']);
const SETUP_SECTIONS = new Set<SetupSection>(['devices', 'thermal', 'data', 'changes']);

/**
 * The open tab lives in the URL rather than in component state, so a refresh
 * returns to the tab being read instead of to Savings — and so a link to a chart
 * is a link to that chart. An unknown value falls back rather than throwing:
 * tabs have been removed and renamed before (Savings was `roi`), and an old
 * bookmark should still open.
 */
function isEnergyTab(value: string | null): value is EnergyTab {
  return value !== null && ENERGY_TABS.has(value as EnergyTab);
}
function isSetupSection(value: string | null): value is SetupSection {
  return value !== null && SETUP_SECTIONS.has(value as SetupSection);
}

/**
 * The old device-day simulator, house setup, home devices and tariff tabs were
 * removed on 2026-08-13 (ENERGY_OPTIMISATION_ARCHITECTURE.md §1.3.4/§1.3.5).
 * They were built on `model_runs` and `tariff_instances`, which nothing in the
 * planner path reads. Home profile answers are edited at /portal/home-profile
 * and the live tariff at Settings → Energy Tariff.
 *
 * The live power schedule belongs to Plan. Measured performance and what it
 * cost belong to History (ENERGY_OPTIMISATION_ARCHITECTURE.md §1.3.7); the two
 * charts shared the Plan tab until 2026-08-13 and were competing for it. Device
 * classification has its own workspace because it changes how future plans are
 * built.
 */
/**
 * For staff looking at a customer's page: whether the customer's subscription lets their home's uploads in.
 * Read from the same columns the upload is checked against; nothing is shown while it is active.
 */
const CustomerSubscriptionNote: React.FC<{ customerId: string }> = ({ customerId }) => {
  const { t } = useLanguage();
  const { data } = useQuery({
    queryKey: ['energy-customer-subscription', customerId],
    queryFn: async () => {
      const { data, error } = await supabase.from('customers')
        .select('subscription_active, subscription_expires_at').eq('id', customerId).maybeSingle();
      if (error) throw error;
      return data;
    },
  });
  if (!data) return null;
  const active = data.subscription_active && (!data.subscription_expires_at || Date.parse(data.subscription_expires_at) > Date.now());
  if (active) return null;
  return (
    <p role="status" className="text-sm text-destructive" data-testid="energy-customer-subscription-inactive">
      {t('Kundens prenumeration är inte aktiv: hemmets data från Home Assistant tas inte emot och inga nya planer görs.',
        "The customer's subscription is not active: the home's data from Home Assistant is not accepted and no new plans are made.")}
    </p>
  );
};

const EnergyModeling: React.FC<EnergyModelingProps> = ({ customerId: propCustomerId, isStaffView = false }) => {
  const { isStaff, customerData } = useAuth();
  const { t } = useLanguage();
  // The same entitlement the Home Assistant upload is accepted on (ha-device-auth.ts): without it the
  // home's uploads are refused, so no plan is made and the page would show a plan that is not running.
  const { isSubscribed, loading: subscriptionLoading, error: subscriptionError } = useSubscription();

  const resolvedCustomerId = propCustomerId || customerData?.id || '';
  const showStaffGlobal = isStaff && !propCustomerId;

  const [defaultHomeId, setDefaultHomeId] = useState<string | null>(null);
  const [homeCount, setHomeCount] = useState(0);
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedHomeId = searchParams.get('home');
  const hasHomeLink = requestedHomeId !== null;
  const { data: linkedHome, isPending: loadingLinkedHome, isError: linkedHomeError } = useQuery({
    queryKey: ['energy-home-link', requestedHomeId, resolvedCustomerId, showStaffGlobal],
    enabled: hasHomeLink,
    retry: false,
    queryFn: async () => {
      const { data, error } = await supabase.from('homes')
        .select('id, customer_id').eq('id', requestedHomeId ?? '').maybeSingle();
      if (error) throw error;
      return data;
    },
  });
  const selectedHomeId = hasHomeLink ? linkedHome?.id ?? null : defaultHomeId;
  const changeHome = useCallback((homeId: string) => {
    if (!hasHomeLink) {
      setDefaultHomeId(homeId);
      return;
    }
    if (homeId === requestedHomeId) return;
    const next = new URLSearchParams(searchParams);
    next.set('home', homeId);
    next.delete('room');
    setSearchParams(next, { replace: true });
  }, [hasHomeLink, requestedHomeId, searchParams, setSearchParams]);
  const requestedTab = searchParams.get('tab');
  const requestedSection = searchParams.get('section');
  const tab: EnergyTab = requestedTab === 'setup' && requestedSection === 'devices' ? 'devices'
    : isEnergyTab(requestedTab) ? requestedTab : isSetupSection(requestedTab) ? 'setup' : 'savings';
  const setupSection: SetupSection = isSetupSection(requestedSection) ? requestedSection
    : isSetupSection(requestedTab) ? requestedTab : 'thermal';
  const setTab = (next: EnergyTab, section?: SetupSection) => {
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set('tab', next);
    if (section) nextParams.set('section', section); else nextParams.delete('section');
    // Replace, so the browser's back button leaves the page rather than
    // walking back through every tab that was looked at.
    setSearchParams(nextParams, { replace: true });
  };

  useEffect(() => {
    if (!resolvedCustomerId || showStaffGlobal || hasHomeLink) return;
    const fetchPrimary = async () => {
      const { data: customer } = await supabase
        .from('customers')
        .select('primary_home_id')
        .eq('id', resolvedCustomerId)
        .single();
      const primaryId = (customer as { primary_home_id?: string })?.primary_home_id;
      if (primaryId) setDefaultHomeId(primaryId);
    };
    fetchPrimary();
  }, [resolvedCustomerId, showStaffGlobal, hasHomeLink]);

  const title = t('Energioptimering', 'Energy Optimisation');
  const header = (
    <div className="flex items-center gap-3">
      <div className="p-2 rounded-lg bg-primary/10">
        <Zap className="w-6 h-6 text-primary" />
      </div>
      <h1 className="text-3xl font-medium">{title}</h1>
    </div>
  );
  // A customer's own page needs an active subscription (owner, 13 December 2026). Staff keep access to
  // every customer's page, with the customer's state beside the home selector. A failed check does not
  // lock a customer out: the upload's own check still decides what is planned.
  if (!isStaff && !isStaffView && !subscriptionError && (subscriptionLoading || !isSubscribed)) {
    return (
      <div className="space-y-6">
        {header}
        {subscriptionLoading ? (
          <p role="status" className="text-muted-foreground">{t('Kontrollerar prenumerationen…', 'Checking the subscription…')}</p>
        ) : (
          <SubscriptionRequiredAlert message={t(
            'Energioptimering kräver en aktiv prenumeration. Utan den tas hemmets data från Home Assistant inte emot och inga nya planer görs.',
            'Energy optimisation needs an active subscription. Without one, the home\'s data from Home Assistant is not accepted and no new plans are made.',
          )} />
        )}
      </div>
    );
  }
  if (hasHomeLink && showStaffGlobal && linkedHome && !linkedHomeError) {
    return <Navigate replace to={{
      pathname: `/portal/customers/${linkedHome.customer_id}/energy-modeling`,
      search: searchParams.toString(),
    }} />;
  }

  if (showStaffGlobal || (hasHomeLink && (loadingLinkedHome || linkedHomeError || linkedHome?.customer_id !== resolvedCustomerId))) {
    return (
      <div className="space-y-6">
        <div className="flex items-center gap-3">
          <div className="p-2 rounded-lg bg-primary/10">
            <Zap className="w-6 h-6 text-primary" />
          </div>
          <h1 className="text-3xl font-medium">{title}</h1>
        </div>
        <div className="flex items-center justify-center min-h-[300px] text-muted-foreground">
          <p role="status">{hasHomeLink
            ? loadingLinkedHome
              ? t('Öppnar det länkade hemmet…', 'Opening the linked home…')
              : t('Det länkade hemmet är inte tillgängligt för ditt konto.', 'The linked home is unavailable to your account.')
            : t('Välj en kund för att se energioptimering.', 'Select a customer to view energy optimisation.')}</p>
        </div>
      </div>
    );
  }

  const tabs: Array<{ key: EnergyTab; label: string }> = [
    { key: 'savings', label: t('Besparing', 'Savings') },
    { key: 'plan', label: t('Plan', 'Plan') },
    { key: 'devices', label: t('Enheter', 'Devices') },
    { key: 'comfort', label: t('Komfort', 'Comfort') },
    { key: 'setup', label: t('Inställningar', 'Setup') },
    { key: 'log', label: t('Logg', 'Log') },
  ];
  const setupSections: Array<{ key: SetupSection; label: string }> = [
    { key: 'thermal', label: t('Termik', 'Thermal') },
    { key: 'data', label: t('Fakturor och data', 'Bills and data') },
    { key: 'changes', label: t('Förändringar i huset', 'Changes to the home') },
  ];

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <div className="p-2 rounded-lg bg-primary/10">
          <Zap className="w-6 h-6 text-primary" />
        </div>
        <h1 className="text-3xl font-medium">{title}</h1>
      </div>

      {isStaffView && resolvedCustomerId && <CustomerSubscriptionNote customerId={resolvedCustomerId} />}

      {resolvedCustomerId && (
        <HomeSelector
          customerId={resolvedCustomerId}
          selectedHomeId={selectedHomeId}
          onHomeChange={changeHome}
          onHomeCountChange={setHomeCount}
        />
      )}

      <Tabs value={tab} onValueChange={value => setTab(value as EnergyTab, value === 'setup' ? setupSection : undefined)}>
        <TabsList className="h-auto w-full justify-start overflow-x-auto">
          {tabs.map(item => (
            <TabsTrigger key={item.key} value={item.key} className="min-h-11 min-w-11 px-2 text-xs sm:px-3 sm:text-sm">{item.label}</TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      {tab === 'setup' && (
        <nav className="flex flex-wrap items-center gap-2" aria-label={t('Inställningar', 'Setup')} data-testid="energy-setup-sections">
          {setupSections.map(item => (
            <Button key={item.key} size="sm" variant={setupSection === item.key ? 'default' : 'outline'}
              aria-current={setupSection === item.key ? 'page' : undefined} onClick={() => setTab('setup', item.key)}>
              {item.label}
            </Button>
          ))}
        </nav>
      )}

      {/*
        Rendered outside TabsContent on purpose. One PlanWorkspace instance stays
        mounted across the plan sections, so switching tabs changes a prop
        instead of remounting and refetching a 72-hour plan each time.
      */}
      {/*
        Every tab below prints times from the same plan, so they share one
        source for the home's timezone rather than each resolving it — and a
        tab that forgot to would quietly fall back to the reader's own clock.
      */}
      <HomeTimeZoneProvider customerId={resolvedCustomerId} homeId={selectedHomeId}>
        {tab === 'savings' ? (
          <SavingsTab customerId={resolvedCustomerId} homeId={selectedHomeId} homeCount={homeCount} />
        ) : tab === 'log' ? (
          <PlanningLog homeId={selectedHomeId} />
        ) : tab === 'comfort' ? (
          <ComfortSchedulesTab key={selectedHomeId} customerId={resolvedCustomerId} homeId={selectedHomeId} />
        ) : tab === 'setup' && (setupSection === 'data' || setupSection === 'changes') ? (
          <SetupRecords customerId={resolvedCustomerId} isStaffView={isStaffView} section={setupSection} />
        ) : (
          <PlanWorkspace
            section={tab === 'devices' ? 'devices' : tab === 'setup' && setupSection !== 'data' && setupSection !== 'changes' ? setupSection : 'plan'}
            customerId={resolvedCustomerId}
            homeId={selectedHomeId}
            accountPath={isStaffView ? `/portal/customers/${resolvedCustomerId}/account` : '/portal/account'}
          />
        )}
      </HomeTimeZoneProvider>
    </div>
  );
};

export default EnergyModeling;
