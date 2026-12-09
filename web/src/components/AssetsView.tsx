import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  fetchAssetJumps,
  fetchAssets,
  labelAssetStructure,
  refreshAllAssets,
  refreshPilotAssets,
  searchSystems,
  type AssetDashboard,
  type AssetLocationNode,
  type AssetSnapshot,
  type AssetTreeNode,
  type SystemHit,
} from '../api.ts';
import { filterAssetSnapshots } from '../assets-filter.ts';
import { sortAssetLocationsByJumps, sortAssetSnapshots, type AssetSortColumn, type AssetSortDirection } from '../assets-sort.ts';

const ASSET_SORT_COLUMNS: Array<{ column: AssetSortColumn; label: string }> = [
  { column: 'asset', label: 'Asset' },
  { column: 'category', label: 'Category' },
  { column: 'quantity', label: 'Quantity' },
  { column: 'unitValue', label: 'Unit value' },
  { column: 'totalValue', label: 'Total value' },
  { column: 'price', label: 'Price' },
];

export function AssetsView() {
  const [dashboard, setDashboard] = useState<AssetDashboard | null>(null);
  const [pilots, setPilots] = useState<AssetSnapshot[]>([]);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('all');
  const [includeShipCargoSearch, setIncludeShipCargoSearch] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>('loading');
  const refreshInFlight = useRef(false);
  const requestGeneration = useRef(0);
  const [expandedPilots, setExpandedPilots] = useState<Set<number>>(new Set());
  const [expandedLocations, setExpandedLocations] = useState<Set<string>>(new Set());
  const [expandedAssets, setExpandedAssets] = useState<Set<number>>(new Set());
  const [sort, setSort] = useState<{ column: AssetSortColumn; direction: AssetSortDirection }>({ column: 'totalValue', direction: 'desc' });
  const [jumpOrigin, setJumpOrigin] = useState<SystemHit | null>(null);
  const [jumpResult, setJumpResult] = useState<{
    origin: SystemHit;
    pilots: AssetSnapshot[];
    jumps?: Record<number, number>;
    error?: string;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const generation = ++requestGeneration.current;
    fetchAssets()
      .then(result => {
        if (cancelled || generation !== requestGeneration.current) return;
        if ('error' in result) {
          setError(result.error);
          setLoadState('error');
        }
        else {
          setDashboard(result.dashboard);
          setPilots(result.pilots);
          setLoadState('ready');
        }
      })
      .catch(() => {
        if (!cancelled && generation === requestGeneration.current) {
          setError('Unable to load assets.');
          setLoadState('error');
        }
      });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!jumpOrigin || loadState !== 'ready') return;
    const controller = new AbortController();
    fetchAssetJumps(jumpOrigin.id, controller.signal)
      .then(jumps => {
        if (!controller.signal.aborted) setJumpResult({ origin: jumpOrigin, pilots, jumps });
      })
      .catch(error => {
        if (!controller.signal.aborted) setJumpResult({ origin: jumpOrigin, pilots, error: error.message });
      });
    return () => controller.abort();
  }, [jumpOrigin, loadState, pilots]);

  const filtered = useMemo(
    () => filterAssetSnapshots(pilots, query, category, { includeShipCargoSearch }),
    [pilots, query, category, includeShipCargoSearch],
  );
  const sorted = useMemo(() => sortAssetSnapshots(filtered, sort), [filtered, sort]);
  const currentJumps = jumpResult?.origin === jumpOrigin && jumpResult.pilots === pilots ? jumpResult : null;
  const nearest = useMemo(
    () => currentJumps?.jumps ? sortAssetLocationsByJumps(sorted, currentJumps.jumps) : null,
    [currentJumps, sorted],
  );
  const assetAccessNotice = useMemo(() => assetAccessMessage(pilots), [pilots]);
  const refreshDisabled = busy != null || loadState === 'loading';

  const updateSort = (column: AssetSortColumn) => {
    setSort(current => current.column === column
      ? { column, direction: current.direction === 'asc' ? 'desc' : 'asc' }
      : { column, direction: defaultSortDirection(column) });
  };

  const doRefreshAll = async () => {
    if (refreshInFlight.current || loadState === 'loading') return;
    refreshInFlight.current = true;
    const generation = ++requestGeneration.current;
    setBusy('all');
    setError(null);
    try {
      const result = await refreshAllAssets();
      if (generation !== requestGeneration.current) return;
      if ('error' in result) setError(result.error);
      else {
        setDashboard(result.dashboard);
        setPilots(result.pilots);
        setExpandedPilots(new Set(result.pilots.map(snapshot => snapshot.pilot.characterId)));
        setLoadState('ready');
      }
    } catch {
      if (generation === requestGeneration.current) setError('Unable to refresh assets.');
    } finally {
      refreshInFlight.current = false;
      setBusy(null);
    }
  };

  const doRefreshPilot = async (characterId: number) => {
    if (refreshInFlight.current || loadState === 'loading') return;
    refreshInFlight.current = true;
    const generation = ++requestGeneration.current;
    setBusy(String(characterId));
    setError(null);
    try {
      const result = await refreshPilotAssets(characterId);
      if (generation !== requestGeneration.current) return;
      if ('error' in result) {
        setError(result.error);
        return;
      }
      setDashboard(result.dashboard);
      setPilots(result.pilots);
      setExpandedPilots(current => new Set(current).add(characterId));
      setLoadState('ready');
    } catch {
      if (generation === requestGeneration.current) setError('Unable to refresh pilot assets.');
    } finally {
      refreshInFlight.current = false;
      setBusy(null);
    }
  };

  const doLabelStructure = async (structureId: number, currentName: string) => {
    const suggested = currentName.startsWith('Unknown structure') ? '' : currentName;
    const name = window.prompt('Structure label', suggested);
    if (name == null) return;
    const trimmed = name.trim();
    if (!trimmed) return;
    setError(null);
    const result = await labelAssetStructure(structureId, trimmed);
    if ('error' in result) {
      setError(result.error);
      return;
    }
    const refreshed = await fetchAssets();
    if ('error' in refreshed) {
      setError(refreshed.error);
      return;
    }
    setDashboard(refreshed.dashboard);
    setPilots(refreshed.pilots);
  };

  const doReauthForStructures = () => {
    const w = window.open('/auth/login', '_blank', 'width=560,height=720');
    const poll = setInterval(() => {
      if (!w || w.closed) {
        clearInterval(poll);
        fetchAssets().then(result => {
          if ('error' in result) setError(result.error);
          else {
            setDashboard(result.dashboard);
            setPilots(result.pilots);
          }
        }).catch(() => setError('Unable to reload assets after re-auth.'));
      }
    }, 500);
  };

  return (
    <main className="assets-view">
      <section className="assets-dashboard" aria-label="Assets dashboard">
        <SummaryCard label="Total Estimated Value" value={dashboard ? formatIsk(dashboard.totalValue) : loadState === 'loading' ? 'Loading...' : 'Unavailable'} />
        <SummaryCard label="Priced Value" value={dashboard ? formatIsk(dashboard.pricedValue) : loadState === 'loading' ? 'Loading...' : 'Unavailable'} />
        <SummaryCard label="Unpriced Stacks" value={dashboard ? dashboard.unpricedStacks.toLocaleString() : loadState === 'loading' ? 'Loading...' : 'Unavailable'} />
        <SummaryCard label="Last Refresh" value={dashboard ? formatTime(dashboard.lastRefreshedAt) : loadState === 'loading' ? 'Loading...' : 'Unavailable'} />
        <button className={`asset-category-card${category === 'all' ? ' active' : ''}`} onClick={() => setCategory('all')}>
          <strong>All assets</strong>
          <span>{dashboard ? formatIsk(dashboard.totalValue) : loadState === 'loading' ? 'Loading...' : 'Unavailable'}</span>
        </button>
        {(dashboard?.categories ?? []).map(card => (
          <button key={card.key} className={`asset-category-card${category === card.key ? ' active' : ''}`} onClick={() => setCategory(card.key)}>
            <strong>{card.label}</strong>
            <span>{formatIsk(card.totalValue)}</span>
            <small>{card.itemCount.toLocaleString()} items · {card.stackCount.toLocaleString()} stacks</small>
          </button>
        ))}
      </section>

      <section className="assets-controls" aria-label="Assets controls">
        <button className="primary" onClick={doRefreshAll} disabled={refreshDisabled}>
          {busy === 'all' ? <RefreshLabel label="Refreshing assets..." /> : 'Refresh All'}
        </button>
        <input className="asset-search-input" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search assets" aria-label="Search assets" />
        <AssetJumpOrigin value={jumpOrigin} onChange={setJumpOrigin} />
        {jumpOrigin && <button type="button" onClick={() => setJumpOrigin(null)}>Clear jump sort</button>}
        <label className="asset-cargo-search-toggle">
          <input
            type="checkbox"
            checked={includeShipCargoSearch}
            onChange={event => setIncludeShipCargoSearch(event.target.checked)}
          />
          <span>Include ship cargo</span>
        </label>
        {category !== 'all' && <button onClick={() => setCategory('all')}>Clear filter</button>}
        {error && <span className="asset-error" role="alert">{error}</span>}
        {!error && assetAccessNotice && <span className="asset-warning" role="status">{assetAccessNotice}</span>}
        {jumpOrigin && loadState === 'ready' && !currentJumps && <span role="status">Calculating jumps…</span>}
        {currentJumps?.error && <span className="asset-error" role="alert">{currentJumps.error}</span>}
      </section>

      <section className="assets-tree" aria-label={nearest ? 'Assets by stargate jumps' : 'Assets tree'}>
        <div className="assets-tree-content">
          {nearest && <div className="assets-column-headings asset-jump-heading" role="status">
            Closest to {jumpOrigin?.name} by stargate jumps
          </div>}
          {!nearest && <div className="assets-column-headings">
            {ASSET_SORT_COLUMNS.map(({ column, label }) => (
              <button
                key={column}
                className={`asset-sort-button${sort.column === column ? ' active' : ''}`}
                onClick={() => updateSort(column)}
                aria-sort={sort.column === column ? (sort.direction === 'asc' ? 'ascending' : 'descending') : 'none'}
              >
                <span>{label}</span>
                {sort.column === column && <span className="asset-sort-indicator" aria-hidden="true">{sort.direction === 'asc' ? '▲' : '▼'}</span>}
              </button>
            ))}
          </div>}
          {loadState === 'loading' && <div className="assets-empty" role="status">Loading assets...</div>}
          {loadState === 'error' && <div className="assets-empty asset-load-error" role="alert">Unable to load assets. Try refreshing.</div>}
          {loadState === 'ready' && nearest?.map(({ pilot, location, jumps }) => (
            <LocationRow
              key={`${pilot.characterId}:${location.locationId}`}
              pilotId={pilot.characterId}
              location={location}
              proximity={{ pilotName: pilot.characterName, jumps }}
              expandedLocations={expandedLocations}
              expandedAssets={expandedAssets}
              setExpandedLocations={setExpandedLocations}
              setExpandedAssets={setExpandedAssets}
              onLabelStructure={doLabelStructure}
              onReauthForStructures={doReauthForStructures}
            />
          ))}
          {loadState === 'ready' && !nearest && sorted.map(snapshot => (
            <PilotRow
              key={snapshot.pilot.characterId}
              snapshot={snapshot}
              busy={busy === String(snapshot.pilot.characterId)}
              refreshDisabled={refreshDisabled}
              expandedPilots={expandedPilots}
              expandedLocations={expandedLocations}
              expandedAssets={expandedAssets}
              setExpandedPilots={setExpandedPilots}
              setExpandedLocations={setExpandedLocations}
              setExpandedAssets={setExpandedAssets}
              onRefresh={doRefreshPilot}
              onLabelStructure={doLabelStructure}
              onReauthForStructures={doReauthForStructures}
            />
          ))}
          {loadState === 'ready' && (nearest ?? sorted).length === 0 && <div className="assets-empty">No assets found.</div>}
        </div>
      </section>
    </main>
  );
}

function AssetJumpOrigin({ value, onChange }: { value: SystemHit | null; onChange: (hit: SystemHit | null) => void }) {
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SystemHit[]>([]);
  const [focused, setFocused] = useState(false);
  const [active, setActive] = useState(-1);
  const optionsId = useId();
  const open = focused && !value && hits.length > 0;

  useEffect(() => {
    if (value || !focused || query.trim().length < 2) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      searchSystems(query, controller.signal).then(results => {
        if (!controller.signal.aborted) {
          setHits(results);
          setActive(results.length ? 0 : -1);
        }
      }).catch(() => {});
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, value, focused]);

  const pick = (hit: SystemHit) => {
    setQuery('');
    setHits([]);
    setActive(-1);
    onChange(hit);
  };

  const handleKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (!open) return;
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        setActive(index => Math.min(index + 1, hits.length - 1));
        break;
      case 'ArrowUp':
        event.preventDefault();
        setActive(index => Math.max(index - 1, 0));
        break;
      case 'Enter':
        if (hits[active]) {
          event.preventDefault();
          pick(hits[active]);
        }
        break;
      case 'Escape':
        event.preventDefault();
        setHits([]);
        break;
    }
  };

  return (
    <div className="asset-jump-search">
      <input
        className="asset-search-input"
        value={value?.name ?? query}
        onChange={event => {
          setQuery(event.target.value);
          setHits([]);
          setActive(-1);
          if (value) onChange(null);
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={handleKey}
        placeholder="Sort by jumps from system"
        aria-label="Sort by jumps from system"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? optionsId : undefined}
        aria-activedescendant={open && hits[active] ? `${optionsId}-${hits[active].id}` : undefined}
      />
      {open && <div className="asset-jump-options" id={optionsId} role="listbox" aria-label="Matching solar systems">
        {hits.map((hit, index) => (
          <div
            key={hit.id}
            id={`${optionsId}-${hit.id}`}
            role="option"
            aria-selected={index === active}
            onMouseDown={event => event.preventDefault()}
            onClick={() => pick(hit)}
          >
            {hit.name}
          </div>
        ))}
      </div>}
    </div>
  );
}

function defaultSortDirection(column: AssetSortColumn): AssetSortDirection {
  return column === 'asset' || column === 'category' || column === 'price' ? 'asc' : 'desc';
}

function SummaryCard({ label, value }: { label: string; value: string }) {
  return <div className="asset-summary-card"><span>{label}</span><strong>{value}</strong></div>;
}

function RefreshLabel({ label }: { label: string }) {
  return (
    <span className="asset-refresh-label" aria-live="polite">
      <span className="asset-loading-spinner" aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}

function assetAccessMessage(pilots: AssetSnapshot[]): string | null {
  if (pilots.length === 0) return null;
  const missingScope = pilots.filter(snapshot => snapshot.pilot.status === 'Missing asset scope').length;
  const needsReauth = pilots.filter(snapshot => snapshot.pilot.status === 'Needs re-auth').length;
  if (missingScope === 0 && needsReauth === 0) return null;
  const parts = [
    missingScope > 0 ? `${missingScope} pilot${missingScope === 1 ? '' : 's'} missing the assets scope` : null,
    needsReauth > 0 ? `${needsReauth} pilot${needsReauth === 1 ? '' : 's'} need re-auth` : null,
  ].filter(Boolean);
  return `Asset access needs EVE re-auth: ${parts.join('; ')}. Use Add character to authorize assets.`;
}

function PilotRow(props: {
  snapshot: AssetSnapshot;
  busy: boolean;
  refreshDisabled: boolean;
  expandedPilots: Set<number>;
  expandedLocations: Set<string>;
  expandedAssets: Set<number>;
  setExpandedPilots: (fn: (current: Set<number>) => Set<number>) => void;
  setExpandedLocations: (fn: (current: Set<string>) => Set<string>) => void;
  setExpandedAssets: (fn: (current: Set<number>) => Set<number>) => void;
  onRefresh: (characterId: number) => void;
  onLabelStructure: (structureId: number, currentName: string) => void;
  onReauthForStructures: () => void;
}) {
  const { snapshot } = props;
  const id = snapshot.pilot.characterId;
  const open = props.expandedPilots.has(id);
  return (
    <div className="asset-pilot">
      <div className="asset-pilot-head">
        <button className="asset-row asset-pilot-row" onClick={() => props.setExpandedPilots(current => toggled(current, id))} aria-expanded={open}>
          <span className="asset-disclosure">{open ? '▾' : '▸'}</span>
          <img
            className="asset-pilot-avatar"
            src={`https://images.evetech.net/characters/${id}/portrait?size=32`}
            alt=""
            loading="lazy"
          />
          <strong>{snapshot.pilot.characterName}</strong>
          <span>{snapshot.pilot.status}</span>
          <span>{formatIsk(snapshot.pilot.totalValue)}</span>
          <span>{snapshot.pilot.locationCount} locations</span>
          <span>{formatTime(snapshot.pilot.lastRefreshedAt)}</span>
        </button>
        <button className="asset-refresh-small" disabled={props.refreshDisabled} onClick={() => props.onRefresh(id)}>
          {props.busy ? <RefreshLabel label="Refreshing..." /> : 'Refresh'}
        </button>
      </div>
      {snapshot.pilot.error && <div className="asset-row-note">{snapshot.pilot.error}</div>}
      {open && snapshot.locations.map(location => (
        <LocationRow key={`${id}:${location.locationId}`} pilotId={id} location={location} {...props} />
      ))}
    </div>
  );
}

function LocationRow(props: {
  pilotId: number;
  location: AssetLocationNode;
  proximity?: { pilotName: string; jumps: number | null };
  expandedLocations: Set<string>;
  expandedAssets: Set<number>;
  setExpandedLocations: (fn: (current: Set<string>) => Set<string>) => void;
  setExpandedAssets: (fn: (current: Set<number>) => Set<number>) => void;
  onLabelStructure: (structureId: number, currentName: string) => void;
  onReauthForStructures: () => void;
}) {
  const key = `${props.pilotId}:${props.location.locationId}`;
  const open = props.expandedLocations.has(key);
  const unresolvedStructure = props.location.status === 'unresolved' && props.location.rawLocationId >= 1_000_000_000;
  const toggle = () => props.setExpandedLocations(current => toggled(current, key));
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    toggle();
  };
  const locationMeta = props.location.status === 'unresolved'
    ? `${props.location.hint ?? 'Access denied or not visible to any authorized pilot'} · ${props.location.rawLocationId}`
    : props.location.systemName && props.location.systemName !== props.location.name
      ? `${props.location.systemName} · ${props.location.type}`
      : props.location.type;
  return (
    <div className="asset-location">
      <div className={`asset-row asset-location-row${props.proximity ? ' asset-location-by-jumps' : ''}`} role="button" tabIndex={0} onClick={toggle} onKeyDown={onKeyDown} aria-expanded={open}>
        <span className="asset-disclosure">{open ? '▾' : '▸'}</span>
        <strong>{props.location.name}</strong>
        <span title={locationMeta}>{locationMeta}</span>
        <span>{formatIsk(props.location.totalValue)}</span>
        <span>{props.location.stackCount} stacks</span>
        {props.proximity && <span className="asset-jump-distance" title={props.proximity.pilotName}>
          <strong>{formatJumpCount(props.proximity.jumps)}</strong> · {props.proximity.pilotName}
        </span>}
        {unresolvedStructure && (
          <span className="asset-location-actions">
            <button
              type="button"
              onClick={event => {
                event.stopPropagation();
                props.onLabelStructure(props.location.rawLocationId, props.location.name);
              }}
            >
              Label structure
            </button>
            <button
              type="button"
              onClick={event => {
                event.stopPropagation();
                props.onReauthForStructures();
              }}
            >
              Re-auth for structure names
            </button>
          </span>
        )}
      </div>
      {open && props.location.assets.map(asset => <AssetRow key={asset.itemId} asset={asset} depth={0} {...props} />)}
    </div>
  );
}

function formatJumpCount(jumps: number | null): string {
  if (jumps == null) return 'No known route';
  return `${jumps} ${jumps === 1 ? 'jump' : 'jumps'}`;
}

function AssetRow(props: {
  asset: AssetTreeNode;
  depth: number;
  expandedAssets: Set<number>;
  setExpandedAssets: (fn: (current: Set<number>) => Set<number>) => void;
}) {
  const hasChildren = props.asset.children.length > 0;
  const open = props.expandedAssets.has(props.asset.itemId);
  const blueprintLabel = props.asset.blueprintCopy ? ' Blueprint copy' : '';
  return (
    <div className="asset-node">
      <button
        className="asset-row asset-item-row"
        style={{ paddingLeft: 24 + props.depth * 18 }}
        onClick={() => hasChildren && props.setExpandedAssets(current => toggled(current, props.asset.itemId))}
        aria-expanded={hasChildren ? open : undefined}
      >
        <span className="asset-disclosure">{hasChildren ? (open ? '▾' : '▸') : ''}</span>
        <img src={`https://images.evetech.net/types/${props.asset.typeId}/icon?size=32`} alt="" />
        <strong>{props.asset.name}{blueprintLabel}</strong>
        <span>{props.asset.categoryLabel}</span>
        <span>{props.asset.quantity.toLocaleString()}</span>
        <span>{props.asset.unitValue == null ? 'Unpriced' : formatIsk(props.asset.unitValue)}</span>
        <span>{formatIsk(props.asset.stackValue)}</span>
        <span>{props.asset.pricingStatus}</span>
      </button>
      {open && props.asset.children.map(child => <AssetRow key={child.itemId} asset={child} depth={props.depth + 1} expandedAssets={props.expandedAssets} setExpandedAssets={props.setExpandedAssets} />)}
    </div>
  );
}

function toggled<T>(current: Set<T>, key: T): Set<T> {
  const next = new Set(current);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

function formatIsk(value: number): string {
  if (value >= 1e12) return `${(value / 1e12).toFixed(2)}T ISK`;
  if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B ISK`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M ISK`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K ISK`;
  return `${Math.round(value).toLocaleString()} ISK`;
}

function formatTime(value: number | null): string {
  if (value == null) return 'Never';
  return new Date(value).toLocaleString();
}
