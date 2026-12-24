import { ArrowUpRight } from 'lucide-react';
import {
  applicationLink,
  ignoredLabels,
  namedLinks,
  unverifiedLinkCount,
  type SenchoLabelResolution,
} from '@/lib/senchoLabels';
import { PROXY_PROVIDER_LABEL, proxyLinksOf, type ProxyRoute } from '@/lib/proxyRoutes';
import { RETIRED_URL_LABEL } from '@/lib/serviceUrlLabel';
import { detectionChips, updatePolicyChip } from './serviceUpdatePolicy';
import type { StackServiceUpdateStatus } from '@/types/imageUpdates';
import { hitTarget } from '@/lib/hit-target';

const LINK_CLASS = 'inline-flex min-w-0 max-w-full items-center gap-1 text-brand hover:underline max-md:min-h-11';
const POLICY_CHIP_CLASS =
  'inline-flex items-center gap-1 rounded-full border border-muted bg-card/40 px-2 py-0.5 font-mono text-[10px] uppercase tracking-[0.14em] text-stat-subtitle';

/** Proxy links shown in full; the rest are summarized. */
const MAX_PROXY_LINKS = 4;

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function originOf(url: string | undefined): string | null {
  if (url === undefined) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

interface ServiceSenchoLinksProps {
  resolution: SenchoLabelResolution | null | undefined;
  service: string | undefined;
  /** A published-port link already opens the application link, so it is not repeated. */
  applicationLinkShown: boolean;
  /** Reverse-proxy routes read from the service's labels. */
  proxyRoutes?: ProxyRoute[];
  /** Set when the retired link label can be renamed in the open compose file by this user. */
  onRenameRetiredUrl?: () => void;
  /** The service's last update check, for the skipped-update chip. */
  updateStatus?: Pick<StackServiceUpdateStatus, 'detection'>;
}

/**
 * Links and diagnostics declared for a service with `io.sencho.*` labels and
 * reverse-proxy routing labels: the named links, the application link when no
 * published port carries it, the proxy hostnames, the update policy in force,
 * the update detection state, and a quiet count of labels Sencho ignored. Every
 * anchor target was validated by the node and is checked again on read.
 */
export function ServiceSenchoLinks({
  resolution, service, applicationLinkShown, proxyRoutes, onRenameRetiredUrl, updateStatus,
}: ServiceSenchoLinksProps) {
  const application = applicationLinkShown ? undefined : applicationLink(resolution, service);
  const named = namedLinks(resolution, service);
  // The application URL's origin is not repeated, whether or not its link shows
  // here: a published-port link may already open it.
  const applicationOrigin = originOf(applicationLink(resolution, service)?.url);
  const proxyLinks = proxyLinksOf(proxyRoutes ?? [])
    .filter(link => link.url !== applicationOrigin);
  const shownProxyLinks = proxyLinks.slice(0, MAX_PROXY_LINKS);
  const hiddenProxyLinks = proxyLinks.slice(MAX_PROXY_LINKS);
  const ignored = ignoredLabels(resolution, service);
  const unverified = unverifiedLinkCount(resolution, service);
  const policyChip = updatePolicyChip(resolution, service);
  const detection = detectionChips(resolution, service, updateStatus);
  const notShown = ignored.length + unverified;
  const canRename = !!onRenameRetiredUrl && ignored.some(entry => entry.key === RETIRED_URL_LABEL);
  if (!application && named.length === 0 && proxyLinks.length === 0 && notShown === 0 && !policyChip && detection.length === 0) return null;

  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11px]" data-testid="service-sencho-links">
      {application && (
        <a href={application.url} target="_blank" rel="noopener noreferrer" title={application.url} className={LINK_CLASS}>
          <span className="min-w-0 truncate">{hostOf(application.url)}</span>
          <ArrowUpRight className="h-3 w-3 shrink-0" strokeWidth={1.5} />
        </a>
      )}
      {named.map(link => (
        <a key={link.name} href={link.url} target="_blank" rel="noopener noreferrer" title={link.url} className={LINK_CLASS}>
          <span className="min-w-0 truncate">{link.name}</span>
          <ArrowUpRight className="h-3 w-3 shrink-0" strokeWidth={1.5} />
        </a>
      ))}
      {shownProxyLinks.map(link => {
        const provider = PROXY_PROVIDER_LABEL[link.provider];
        const route = link.name === null ? `${provider} route` : `${provider} route ${link.name}`;
        return (
          <a
            key={link.url}
            href={link.url}
            target="_blank"
            rel="noopener noreferrer"
            title={`${route}: ${link.url}`}
            data-testid="service-proxy-link"
            className={LINK_CLASS}
          >
            <span className="min-w-0 truncate">{hostOf(link.url)}</span>
            <ArrowUpRight className="h-3 w-3 shrink-0" strokeWidth={1.5} />
          </a>
        );
      })}
      {hiddenProxyLinks.length > 0 && (
        <span
          className="text-stat-subtitle"
          title={hiddenProxyLinks.map(link => `${PROXY_PROVIDER_LABEL[link.provider]} route${link.name === null ? '' : ` ${link.name}`}: ${link.url}`).join('\n')}
          data-testid="service-proxy-more"
        >
          +{hiddenProxyLinks.length}
        </span>
      )}
      {policyChip && (
        <span className={POLICY_CHIP_CLASS} title={policyChip.title} data-testid="service-update-policy">
          {policyChip.label}
        </span>
      )}
      {detection.map(chip => (
        <span key={chip.key} className={POLICY_CHIP_CLASS} title={chip.title} data-testid={`service-update-detection-${chip.key}`}>
          {chip.label}
        </span>
      ))}
      {notShown > 0 && (
        <span
          className="text-warning"
          title={[
            ...ignored.map(entry => `${entry.key}: ${entry.reason ?? 'ignored'}`),
            ...(unverified > 0 ? [`${unverified} link${unverified === 1 ? '' : 's'} this version of Sencho could not verify`] : []),
          ].join('\n')}
          data-testid="service-sencho-ignored"
        >
          {notShown} Sencho label{notShown === 1 ? '' : 's'} ignored
        </span>
      )}
      {canRename && (
        <button
          type="button"
          onClick={onRenameRetiredUrl}
          className={hitTarget('grow', 'font-mono text-[10px] uppercase text-brand hover:underline')}
          data-testid="service-sencho-rename-retired"
        >
          Rename to io.sencho.url
        </button>
      )}
    </div>
  );
}
