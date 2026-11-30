import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ServiceSenchoLinks } from './ServiceSenchoLinks';
import { serviceUpdateButtonState, updatePolicyChip } from './serviceUpdatePolicy';
import { readSenchoLabels } from '@/lib/senchoLabels';
import { readProxyRouteList } from '@/lib/proxyRoutes';

function resolution(services: Record<string, unknown>, entries: unknown[] = []) {
  return readSenchoLabels({ renderable: true, services, entries });
}

describe('ServiceSenchoLinks', () => {
  it('opens each link at the address the label declared, never rewritten to a host the hub knows', () => {
    // A hostless remote node has no address of its own; the declared URL is all there is.
    render(
      <ServiceSenchoLinks
        resolution={resolution({
          web: { links: [{ name: null, url: 'https://app.example.com/x?y=1' }, { name: 'docs', url: 'http://docs.internal:8080/' }], order: null, hidden: false },
        })}
        service="web"
        applicationLinkShown={false}
      />,
    );
    expect(screen.getByRole('link', { name: 'app.example.com' })).toHaveAttribute('href', 'https://app.example.com/x?y=1');
    expect(screen.getByRole('link', { name: 'docs' })).toHaveAttribute('href', 'http://docs.internal:8080/');
  });

  it('renders link names as text, so markup in a name from a node is never interpreted', () => {
    const { container } = render(
      <ServiceSenchoLinks
        resolution={resolution({ web: { links: [{ name: 'docs', url: 'https://docs.example.com' }], order: null, hidden: false } },
          [{ service: 'web', key: 'io.sencho.x', state: 'unsupported', reason: '<img src=x onerror=alert(1)>' }])}
        service="web"
        applicationLinkShown
      />,
    );
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByTestId('service-sencho-ignored').getAttribute('title')).toContain('<img src=x onerror=alert(1)>');
  });

  it('renders nothing for a service without links or ignored labels', () => {
    const { container } = render(
      <ServiceSenchoLinks resolution={resolution({ web: { links: [], order: null, hidden: false } })} service="web" applicationLinkShown={false} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});

describe('retired link label', () => {
  const retired = resolution(
    { web: { links: [], order: null, hidden: false } },
    [{ service: 'web', key: 'sencho.service.url', state: 'unsupported', reason: 'Rename or remove this label.' }],
  );

  it('offers the rename only when the caller allows it, and runs it on click', () => {
    const onRename = vi.fn();
    const { rerender } = render(<ServiceSenchoLinks resolution={retired} service="web" applicationLinkShown={false} />);
    expect(screen.getByTestId('service-sencho-ignored')).toHaveTextContent('1 Sencho label ignored');
    expect(screen.queryByTestId('service-sencho-rename-retired')).toBeNull();

    rerender(<ServiceSenchoLinks resolution={retired} service="web" applicationLinkShown={false} onRenameRetiredUrl={onRename} />);
    fireEvent.click(screen.getByRole('button', { name: 'Rename to io.sencho.url' }));
    expect(onRename).toHaveBeenCalledTimes(1);
  });

  it('does not offer the rename for other ignored labels', () => {
    const other = resolution(
      { web: { links: [], order: null, hidden: false } },
      [{ service: 'web', key: 'io.sencho.future', state: 'unsupported', reason: 'Sencho does not recognize this label.' }],
    );
    render(<ServiceSenchoLinks resolution={other} service="web" applicationLinkShown={false} onRenameRetiredUrl={vi.fn()} />);
    expect(screen.queryByTestId('service-sencho-rename-retired')).toBeNull();
  });
});

describe('update policy', () => {
  const policy = (update: string | null) => resolution({
    web: { links: [], order: null, hidden: false, update, notifyRoute: null },
  });

  it.each([
    ['manual', 'Updates: manual'],
    ['disabled', 'Updates: off'],
    ['invalid', 'Updates: unattended off'],
  ])('shows the %s chip with a tooltip naming the label', (value, label) => {
    render(<ServiceSenchoLinks resolution={policy(value)} service="web" applicationLinkShown={false} />);
    const chip = screen.getByTestId('service-update-policy');
    expect(chip).toHaveTextContent(label);
    expect(chip.getAttribute('title')).toContain('io.sencho.update');
  });

  it('shows no chip for an auto or absent policy', () => {
    const { container } = render(<ServiceSenchoLinks resolution={policy('auto')} service="web" applicationLinkShown={false} />);
    expect(container).toBeEmptyDOMElement();
    expect(updatePolicyChip(policy('auto'), 'web')).toBeNull();
    expect(updatePolicyChip(policy(null), 'web')).toBeNull();
  });

  it('reads the policy for the given service only', () => {
    expect(updatePolicyChip(policy('manual'), 'db')).toBeNull();
    expect(updatePolicyChip(null, 'web')).toBeNull();
  });

  it('disables the service Update affordance for disabled, and only for disabled', () => {
    expect(serviceUpdateButtonState(policy('disabled'), 'web')).toEqual({
      disabled: true,
      title: expect.stringContaining('io.sencho.update'),
    });
    expect(serviceUpdateButtonState(policy('manual'), 'web')).toEqual({ disabled: false });
    expect(serviceUpdateButtonState(policy('invalid'), 'web')).toEqual({ disabled: false });
    expect(serviceUpdateButtonState(policy('auto'), 'web')).toEqual({ disabled: false });
    expect(serviceUpdateButtonState(policy('disabled'), 'db')).toEqual({ disabled: false });
  });
});

describe('reverse-proxy route links', () => {
  const route = (over: Record<string, unknown> = {}) => ({
    provider: 'traefik', name: 'web', urls: ['https://proxy.example.com'], wildcards: [], unreadHosts: false, ...over,
  });
  const routesOf = (raw: unknown) => {
    const routes = readProxyRouteList(raw);
    if (routes === undefined) throw new Error('expected a route list');
    return routes;
  };

  it('renders the host as a link titled with the provider, route name and URL', () => {
    render(
      <ServiceSenchoLinks
        resolution={resolution({ web: { links: [], order: null, hidden: false } })}
        service="web"
        applicationLinkShown={false}
        proxyRoutes={routesOf([route()])}
      />,
    );
    const link = screen.getByRole('link', { name: 'proxy.example.com' });
    expect(link).toHaveAttribute('href', 'https://proxy.example.com');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(link).toHaveAttribute('title', 'Traefik route web: https://proxy.example.com');
  });

  it('does not repeat the application link origin, whether or not that link shows', () => {
    const base = resolution({ web: { links: [{ name: null, url: 'https://app.example.com' }], order: null, hidden: false } });
    const { rerender } = render(
      <ServiceSenchoLinks resolution={base} service="web" applicationLinkShown={false} proxyRoutes={routesOf([route({ urls: ['https://app.example.com'] })])} />,
    );
    expect(screen.getAllByRole('link').filter(a => a.getAttribute('href') === 'https://app.example.com')).toHaveLength(1);
    rerender(
      <ServiceSenchoLinks resolution={base} service="web" applicationLinkShown proxyRoutes={routesOf([route({ urls: ['https://app.example.com'] })])} />,
    );
    expect(screen.queryByRole('link', { name: 'app.example.com' })).toBeNull();
    expect(screen.queryAllByRole('link')).toHaveLength(0);
  });

  it('shows at most four proxy links and summarizes the rest', () => {
    const urls = [1, 2, 3, 4, 5, 6].map(index => `https://app${index}.example.com`);
    render(
      <ServiceSenchoLinks
        resolution={resolution({ web: { links: [], order: null, hidden: false } })}
        service="web"
        applicationLinkShown={false}
        proxyRoutes={routesOf([route({ urls })])}
      />,
    );
    expect(screen.getAllByTestId('service-proxy-link')).toHaveLength(4);
    const more = screen.getByTestId('service-proxy-more');
    expect(more).toHaveTextContent('+2');
    expect(more.getAttribute('title')).toContain('https://app5.example.com');
    expect(more.getAttribute('title')).toContain('https://app6.example.com');
    expect(more.getAttribute('title')).not.toContain('https://app1.example.com');
  });

  it('drops an unsafe URL and an unknown provider, and renders nothing when every route is dropped', () => {
    const { rerender } = render(
      <ServiceSenchoLinks
        resolution={resolution({ web: { links: [], order: null, hidden: false } })}
        service="web"
        applicationLinkShown={false}
        proxyRoutes={routesOf([
          route({ urls: ['javascript:alert(1)', 'https://user:pass@secret.example.com', 'https://ok.example.com'] }),
          { provider: 'nginx', name: null, urls: ['https://unknown.example.com'], wildcards: [], unreadHosts: false },
        ])}
      />,
    );
    const links = screen.getAllByTestId('service-proxy-link');
    expect(links.map(link => link.getAttribute('href'))).toEqual(['https://ok.example.com']);
    expect(screen.queryByRole('link', { name: /secret/ })).toBeNull();
    rerender(
      <ServiceSenchoLinks
        resolution={resolution({ web: { links: [], order: null, hidden: false } })}
        service="web"
        applicationLinkShown={false}
        proxyRoutes={routesOf([{ provider: 'nginx', name: null, urls: ['https://unknown.example.com'], wildcards: [], unreadHosts: false }])}
      />,
    );
    expect(screen.queryByTestId('service-sencho-links')).toBeNull();
  });

  it('renders nothing for an entry without the field', () => {
    const { container } = render(
      <ServiceSenchoLinks resolution={resolution({ web: { links: [], order: null, hidden: false } })} service="web" applicationLinkShown={false} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});

describe('update detection chips', () => {
  const base = { links: [], order: null, hidden: false };

  it('shows Update checks: off from the label itself', () => {
    render(
      <ServiceSenchoLinks resolution={resolution({ web: { ...base, updateCheck: false } })} service="web" applicationLinkShown={false} />,
    );
    expect(screen.getByTestId('service-update-detection-off')).toHaveTextContent('Update checks: off');
    expect(screen.queryByTestId('service-update-detection-ignored')).toBeNull();
  });

  it('shows Update skipped only when the last check actually skipped an update', () => {
    const declared = resolution({ web: { ...base, updateIgnore: [{ kind: 'tag', tag: '2.0.0' }] } });
    const { rerender } = render(
      <ServiceSenchoLinks resolution={declared} service="web" applicationLinkShown={false} updateStatus={{}} />,
    );
    // A skip label that matched nothing claims nothing.
    expect(screen.queryByTestId('service-update-detection-ignored')).toBeNull();
    rerender(
      <ServiceSenchoLinks resolution={declared} service="web" applicationLinkShown={false} updateStatus={{ detection: 'ignored' }} />,
    );
    expect(screen.getByTestId('service-update-detection-ignored')).toHaveTextContent('Update skipped');
  });

  it('renders nothing new for a service without the labels', () => {
    const { container } = render(
      <ServiceSenchoLinks resolution={resolution({ web: base })} service="web" applicationLinkShown={false} updateStatus={{}} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
