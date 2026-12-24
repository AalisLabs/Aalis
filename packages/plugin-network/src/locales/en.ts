import { defineLocale } from '@aalis/schema-i18n';
import type { Source } from '../texts.js';

export default defineLocale<Source>()({
  displayName: 'Network egress',
  egressesLabel: 'Named egresses',
  egressesDescription:
    'Proxy egresses to choose from, each with a name and a proxy address. Direct connection is built in under the name direct and need not be added here. Plugin instances choose an egress by name.',
  egressNameLabel: 'Name',
  egressNameDescription:
    'Name of the egress: letters, digits, underscores or hyphens, starting with a letter or digit, at most 32 characters, and not direct.',
  egressUrlLabel: 'Proxy address',
  egressUrlDescription:
    'Address of the HTTP proxy, written as http://host:port without a path. If the proxy requires authentication, fill in the two fields below.',
  egressUsernameLabel: 'Proxy user name',
  egressUsernameDescription: 'Fill in when the proxy requires authentication; leave empty otherwise.',
  egressPasswordLabel: 'Proxy password',
  egressPasswordDescription: 'Fill in when the proxy requires authentication; leave empty otherwise.',
  defaultEgressLabel: 'Default egress',
  defaultEgressDescription:
    'Plugin instances without an egress of their own use this one; it starts as direct. If it is set to a metered proxy, every instance without its own egress uses it, including web fetches that other people in a chat can trigger. Connections to loopback addresses are always direct.',
  instanceEgressLabel: 'Egress per instance',
  instanceEgressDescription:
    'Assign an egress to individual plugin instances, overriding the default egress. Services on the local network are not loopback; when the default egress is a proxy, instances that connect to them must be assigned direct here.',
  instanceLabel: 'Plugin instance',
  instanceDescription: 'Id of the plugin instance; additional instances are written as package-name:suffix.',
  instanceEgressValueLabel: 'Egress',
  instanceEgressValueDescription: 'Egress for this instance: direct, or one of the names listed above.',
  policyLabel: 'Egress policy',
  policyDescription:
    'Targets of web addresses given by models, users or incoming messages are checked against these rules. Service addresses written in plugin settings are not subject to them.',
  blockPrivateLabel: 'Allow public addresses only',
  blockPrivateDescription:
    'When on, loopback, local network, link-local, cloud metadata, reserved and documentation addresses are refused and only public unicast addresses are allowed. When off, all of them can be reached; turn it off only in a fully trusted local environment.',
  denyCidrsLabel: 'Additionally denied ranges',
  denyCidrsDescription:
    'Also refuse these ranges, written as address/prefix length or a single address, IPv4 or IPv6, for example 100.64.0.0/10 or fd00::/8. An IPv4 range also covers IPv6 addresses in IPv4-mapped or NAT64 form. Not affected by the switch above.',
  allowedPortsLabel: 'Allowed ports only',
  allowedPortsDescription:
    'When not empty, only these target ports are allowed, written as integers from 1 to 65535, for example 80 or 443; empty means no limit.',
  trustedHostsLabel: 'Hosts exempt from address checks',
  trustedHostsDescription:
    'Addresses of these hosts are not checked against the rules above, so they can be reached even on this machine or the local network. Write a host name or an IP address without scheme or port; entries are compared literally. List only local or internal services the model really needs to open, for example localhost.',
  inboundLabel: 'Inbound',
  inboundDescription:
    'Every listening port first checks the host name and origin of a request against these settings, then does its own authentication.',
  allowedHostsLabel: 'Host allowlist',
  allowedHostsDescription:
    'Host names in the browser address bar when a service is reached through a reverse proxy or a domain name, without scheme or wildcards; a port, if given, is ignored when comparing. IP addresses, localhost and the listen address need not be added.',
  listenBeyondLoopbackLabel: 'Allow listening beyond loopback',
  listenBeyondLoopbackDescription:
    'When off, listening ports can bind only loopback addresses (127.0.0.1, ::1, localhost); a listen address such as 0.0.0.0 or a local network address is refused and nothing listens. When on, the host name and origin checks still apply.',
  badEgressUrl: 'Write the proxy address as http://host:port, without user name, password, path, query or fragment',
  badCidr:
    '{entry} is not a range: write address/prefix length or a single address, IPv4 or IPv6, for example 100.64.0.0/10 or fd00::/8',
  badPort: '{entry} is not a port: write an integer from 1 to 65535, for example 443',
  badTrustedHost: '{entry} is not a host name or IP address: leave out scheme, port, path and wildcards',
  badAllowedHost: '{entry} is not a host name: write only the host name, without a scheme, user name, path or wildcard',
  invalidUrl: '{url} is not a web address.',
  protocolNotAllowed: 'Only http and https addresses can be fetched; got {protocol}.',
  portNotAllowed: 'Access to port {port} refused: it is not among the allowed ports.',
  localName: 'Access to the local host name {host} refused.',
  notPublic: 'Access refused: {host} resolves to {address}, which is not a public unicast address.',
  reservedBenchmark:
    'Access refused: {host} resolves to {address}, which is in 198.18.0.0/15. This range is reserved for network benchmarking and is commonly used by the fake-ip mode of local proxy software: while that mode is on, every name resolves into this range on this machine and all fetches are refused.',
  deniedRange: 'Access refused: {host} resolves to {address}, which is in an additionally denied range.',
  resolveFailedViaProxy:
    'Before fetching {host} through a proxy egress it has to be resolved and checked on this machine, and it could not be resolved: {reason}',
  tooManyRedirects: 'More than {max} redirects.',
  policyInvalid:
    'The egress policy is invalid: {path} {reason}. Until the egress policy of the network egress settings is corrected, web addresses given by models, users or incoming messages are all refused.',
  unknownEgress:
    'The egress {egress} of plugin instance {instance} is not defined; all its outbound connections are refused.',
  unknownDefaultEgress:
    'The default egress {egress} is not defined; all outbound connections of plugin instances without an egress of their own are refused.',
  duplicateEgress: 'The egress name {name} is used twice; only the first one is used.',
  badEgressPassword: 'The password of egress {name} is invalid, so this egress is not used: {reason}.',
  egressPasswordMissing: 'the referenced key {key} is not in the secret store',
  duplicateInstance: 'Plugin instance {instance} is assigned an egress twice; only the first entry is used.',
  tunnelFailed:
    'Proxy egress {egress} did not open a tunnel to {target}: {reason}. Check its proxy address in the network egress settings (HTTP proxies only) and that the proxy is running.',
  tunnelRefused: 'Proxy egress {egress} did not open a tunnel to {target}: the proxy answered {status}.',
  publicProxyBadTarget: 'The local proxy accepts only CONNECT (host:port) and http requests in absolute form.',
  publicProxyRefused: 'The local proxy did not connect {target}: {reason}',
  publicProxyError: 'Local proxy error: {reason}',
  listenRefused:
    'The listen address {host} is not a loopback address: first turn on Allow listening beyond loopback under Inbound in the network egress settings.',
  hostNotAllowed:
    'The host name of the request is not one this service accepts (when accessing through a reverse proxy or a domain name, add it to the Host allowlist under Inbound in the network egress settings).',
  crossOrigin:
    'The request comes from a different origin than this service (behind a reverse proxy, the proxy must forward the original Host).',
  envProxyIgnored:
    'Proxy settings in environment variables ({names, list}) have no effect: outbound connections follow only the network egress settings.',
  egressSummary:
    'Network egress: default {default}; {count, plural, =0 {no egress assigned per instance} other {assigned per instance {assignments, list}}}',
});
