import {
	CheckCircle2,
	Loader2,
	Network,
	RefreshCw,
	ShieldCheck,
	XCircle,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { AlertBlock } from "@/components/shared/alert-block";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/utils/api";

const PLACEMENT_PRESETS = [
	{ label: "Any node", constraints: [] as string[] },
	{
		label: "Router nodes",
		constraints: ["node.labels.role==router"],
	},
	{ label: "Workers only", constraints: ["node.role==worker"] },
	{ label: "Managers only", constraints: ["node.role==manager"] },
];

export const ManageTraefikCluster = () => {
	const {
		data: status,
		isLoading,
		refetch: refetchStatus,
	} = api.settings.getTraefikClusterStatus.useQuery(undefined, {
		refetchInterval: 10_000,
	});
	const { data: dnsProviders } = api.dnsProvider.all.useQuery();
	const { data: managedCerts, refetch: refetchCerts } =
		api.settings.listManagedCertificates.useQuery(undefined, {
			enabled: Boolean(status?.config?.enabled),
			refetchInterval: 15_000,
		});
	const { data: nodeStatsAgent, refetch: refetchAgent } =
		api.settings.getNodeStatsAgentStatus.useQuery(undefined, {
			refetchInterval: 15_000,
		});

	const convertMutation =
		api.settings.convertTraefikToSwarmService.useMutation();
	const updateMutation = api.settings.updateTraefikClusterConfig.useMutation();
	const renewCertMutation = api.settings.renewManagedCertificate.useMutation();
	const reconcileMutation =
		api.settings.reconcileManagedCertificates.useMutation();
	const setupAgentMutation = api.settings.setupNodeStatsAgent.useMutation();
	const removeAgentMutation = api.settings.removeNodeStatsAgent.useMutation();

	const [mode, setMode] = useState<"replicated" | "global">("replicated");
	const [replicas, setReplicas] = useState("1");
	const [publishMode, setPublishMode] = useState<"ingress" | "host">("ingress");
	const [constraintsText, setConstraintsText] = useState("");
	const [acmeEmail, setAcmeEmail] = useState("");
	const [acmeStaging, setAcmeStaging] = useState(false);
	const [acmeDnsProviderId, setAcmeDnsProviderId] = useState<string>("none");

	const hydratedKeyRef = useRef<string | null>(null);
	const serverConfigSignature = status?.config
		? JSON.stringify(status.config)
		: null;

	useEffect(() => {
		if (!status?.config || !serverConfigSignature) return;
		if (hydratedKeyRef.current === serverConfigSignature) return;
		hydratedKeyRef.current = serverConfigSignature;
		setMode(status.config.mode);
		setReplicas(String(status.config.replicas));
		setPublishMode(status.config.publishMode);
		setConstraintsText(status.config.placementConstraints.join("\n"));
		setAcmeEmail(status.config.acmeEmail ?? "");
		setAcmeStaging(status.config.acmeStaging);
		setAcmeDnsProviderId(status.config.acmeDnsProviderId ?? "none");
	}, [status?.config, serverConfigSignature]);

	const buildPayload = () => {
		const parsedReplicas = Math.max(
			1,
			Math.min(20, Number.parseInt(replicas, 10) || 1),
		);
		const placementConstraints = constraintsText
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean);
		return {
			mode,
			replicas: parsedReplicas,
			publishMode,
			placementConstraints,
			acmeEmail: acmeEmail.trim() || null,
			acmeStaging,
			acmeDnsProviderId:
				acmeDnsProviderId === "none" ? null : acmeDnsProviderId,
		};
	};

	const onConvert = async () => {
		try {
			await convertMutation.mutateAsync(buildPayload());
			toast.success(
				"Traefik converted to a stateless Swarm service with ingress mesh.",
			);
			await Promise.all([refetchStatus(), refetchCerts()]);
		} catch (error) {
			toast.error(
				error instanceof Error
					? error.message
					: "Failed to convert Traefik to Swarm service",
			);
		}
	};

	const onSave = async () => {
		try {
			await updateMutation.mutateAsync({
				...buildPayload(),
				enabled: true,
			});
			toast.success("Traefik Swarm service configuration applied.");
			await Promise.all([refetchStatus(), refetchCerts()]);
		} catch (error) {
			toast.error(
				error instanceof Error
					? error.message
					: "Failed to update Traefik Swarm service",
			);
		}
	};

	const isSwarmManaged = Boolean(
		status?.resourceType === "service" && status?.config?.enabled,
	);

	return (
		<div className="w-full">
			<Card className="h-full bg-sidebar p-1.5 sm:p-2.5 rounded-xl max-w-5xl mx-auto">
				<div className="rounded-xl bg-background shadow-md">
					<CardHeader className="flex flex-row items-start justify-between gap-4">
						<div>
							<CardTitle className="text-xl flex items-center gap-2">
								<Network className="size-5 text-muted-foreground" />
								Traefik Swarm Service &amp; TLS
								{status && (
									<Badge variant={isSwarmManaged ? "default" : "secondary"}>
										{isSwarmManaged
											? "Swarm Service"
											: status.resourceType === "standalone"
												? "Standalone Container"
												: status.resourceType}
									</Badge>
								)}
							</CardTitle>
							<CardDescription>
								Run Traefik as a stateless, scalable Swarm service with
								cluster-wide ingress mesh (NodePort on every node) and
								centralized ACME certificates.
							</CardDescription>
						</div>
						{status?.service && (
							<Badge
								variant={
									status.service.runningReplicas >=
									status.service.desiredReplicas
										? "default"
										: "destructive"
								}
							>
								{status.service.runningReplicas}/
								{status.service.desiredReplicas} running
							</Badge>
						)}
					</CardHeader>

					<CardContent className="px-3 sm:px-6 space-y-6 py-6 border-t">
						{isLoading ? (
							<div className="flex items-center gap-2 text-sm text-muted-foreground">
								<Loader2 className="size-4 animate-spin" />
								Loading Traefik cluster status...
							</div>
						) : (
							<>
								{!isSwarmManaged && (
									<AlertBlock type="info">
										Converting Traefik to a managed Swarm service removes local
										config bind mounts, serves dynamic routes and TLS certs from
										Dokploy over HTTP, publishes ports 80/443 on every Swarm
										node via Swarm ingress mesh, and imports existing certs from{" "}
										<code>acme.json</code>.
									</AlertBlock>
								)}

								<div className="grid md:grid-cols-2 gap-4">
									<div className="space-y-2">
										<Label htmlFor="traefik-mode">Scheduling Mode</Label>
										<Select
											value={mode}
											onValueChange={(v) =>
												setMode(v as "replicated" | "global")
											}
										>
											<SelectTrigger id="traefik-mode">
												<SelectValue />
											</SelectTrigger>
											<SelectContent>
												<SelectItem value="replicated">
													Replicated (scale to N replicas)
												</SelectItem>
												<SelectItem value="global">
													Global (1 per matching node)
												</SelectItem>
											</SelectContent>
										</Select>
									</div>

									{mode === "replicated" && (
										<div className="space-y-2">
											<Label htmlFor="traefik-replicas">Replicas</Label>
											<Input
												id="traefik-replicas"
												type="number"
												min={1}
												max={20}
												value={replicas}
												onChange={(e) => setReplicas(e.target.value)}
											/>
										</div>
									)}

									<div className="space-y-2">
										<Label htmlFor="traefik-publish-mode">
											Port Publish Mode
										</Label>
										<Select
											value={publishMode}
											onValueChange={(v) =>
												setPublishMode(v as "ingress" | "host")
											}
										>
											<SelectTrigger id="traefik-publish-mode">
												<SelectValue />
											</SelectTrigger>
											<SelectContent>
												<SelectItem value="ingress">
													Ingress Mesh (every node routes to Traefik)
												</SelectItem>
												<SelectItem value="host">
													Host Mode (direct on Traefik node only)
												</SelectItem>
											</SelectContent>
										</Select>
									</div>

									<div className="space-y-2">
										<Label htmlFor="traefik-acme-email">
											ACME / Let&apos;s Encrypt Email
										</Label>
										<Input
											id="traefik-acme-email"
											type="email"
											placeholder="ops@example.com"
											value={acmeEmail}
											onChange={(e) => setAcmeEmail(e.target.value)}
										/>
									</div>

									<div className="space-y-2">
										<Label htmlFor="traefik-dns-provider">
											DNS-01 Provider (Wildcards &amp; Multi-Node)
										</Label>
										<Select
											value={acmeDnsProviderId}
											onValueChange={setAcmeDnsProviderId}
										>
											<SelectTrigger id="traefik-dns-provider">
												<SelectValue placeholder="HTTP-01 only" />
											</SelectTrigger>
											<SelectContent>
												<SelectItem value="none">
													None (HTTP-01 challenge)
												</SelectItem>
												{dnsProviders?.map((p) => (
													<SelectItem
														key={p.dnsProviderId}
														value={p.dnsProviderId}
													>
														{p.name} ({p.providerType})
													</SelectItem>
												))}
											</SelectContent>
										</Select>
									</div>

									<div className="flex items-center justify-between rounded-lg border p-3">
										<div className="space-y-0.5">
											<Label htmlFor="traefik-acme-staging">
												Let&apos;s Encrypt Staging
											</Label>
											<p className="text-xs text-muted-foreground">
												Use staging CA while testing DNS/wildcard setups.
											</p>
										</div>
										<Switch
											id="traefik-acme-staging"
											checked={acmeStaging}
											onCheckedChange={setAcmeStaging}
										/>
									</div>
								</div>

								<div className="space-y-2">
									<div className="flex items-center justify-between flex-wrap gap-2">
										<Label htmlFor="traefik-constraints">
											Placement Constraints (one per line, empty = any node)
										</Label>
										<div className="flex flex-wrap gap-1.5">
											{PLACEMENT_PRESETS.map((preset) => (
												<Button
													key={preset.label}
													type="button"
													size="sm"
													variant="outline"
													onClick={() =>
														setConstraintsText(preset.constraints.join("\n"))
													}
												>
													{preset.label}
												</Button>
											))}
										</div>
									</div>
									<Textarea
										id="traefik-constraints"
										rows={2}
										placeholder="Leave empty to schedule anywhere, or e.g. node.labels.role==router"
										value={constraintsText}
										onChange={(e) => setConstraintsText(e.target.value)}
									/>
								</div>

								<div className="flex items-center justify-end gap-3">
									{isSwarmManaged ? (
										<Button
											onClick={onSave}
											isLoading={updateMutation.isPending}
										>
											Apply Traefik Service Changes
										</Button>
									) : (
										<Button
											onClick={onConvert}
											isLoading={convertMutation.isPending}
										>
											Convert Traefik to Swarm Service
										</Button>
									)}
								</div>

								{status?.service && status.service.tasks.length > 0 && (
									<div className="rounded-lg border p-4 space-y-2">
										<div className="flex items-center justify-between text-sm font-medium">
											<span>Active Traefik Swarm Tasks</span>
											<span className="text-xs text-muted-foreground font-mono">
												{status.service.image.split("@")[0]}
											</span>
										</div>
										<ul className="divide-y text-sm">
											{status.service.tasks.map((task) => (
												<li
													key={task.id}
													className="py-1.5 flex items-center justify-between gap-2"
												>
													<span className="flex items-center gap-2">
														{task.state === "running" ? (
															<CheckCircle2 className="size-4 text-green-500" />
														) : (
															<XCircle className="size-4 text-red-500" />
														)}
														<span className="font-mono text-xs">{task.id}</span>
														<span>{task.node}</span>
													</span>
													<span className="text-xs text-muted-foreground">
														{task.error
															? `${task.state}: ${task.error}`
															: task.state}
													</span>
												</li>
											))}
										</ul>
									</div>
								)}

								{isSwarmManaged && (
									<div className="rounded-lg border p-4 space-y-3">
										<div className="flex items-center justify-between gap-2">
											<div className="flex items-center gap-2 text-sm font-medium">
												<ShieldCheck className="size-4 text-muted-foreground" />
												Managed ACME Certificates
											</div>
											<Button
												size="sm"
												variant="outline"
												isLoading={reconcileMutation.isPending}
												onClick={async () => {
													try {
														const res = await reconcileMutation.mutateAsync();
														toast.success(
															`Checked ${res.checked} domain(s): ${res.renewed} renewed, ${res.failed} failed.`,
														);
														await refetchCerts();
													} catch (error) {
														toast.error(
															error instanceof Error
																? error.message
																: "Certificate reconciliation failed",
														);
													}
												}}
											>
												<RefreshCw className="size-3.5 mr-1.5" />
												Reconcile Now
											</Button>
										</div>

										{!managedCerts || managedCerts.length === 0 ? (
											<p className="text-sm text-muted-foreground">
												No managed certificates yet. HTTPS domains using
												Let&apos;s Encrypt are issued automatically.
											</p>
										) : (
											<ul className="divide-y text-sm">
												{managedCerts.map((cert) => (
													<li
														key={cert.certificateId}
														className="py-2 flex items-center justify-between gap-3 flex-wrap"
													>
														<div className="space-y-0.5">
															<div className="flex items-center gap-2">
																<span className="font-medium">
																	{cert.domain}
																</span>
																<Badge
																	variant={
																		cert.status === "active"
																			? "default"
																			: cert.status === "error"
																				? "destructive"
																				: "secondary"
																	}
																>
																	{cert.status}
																</Badge>
																<Badge variant="outline">
																	{cert.challengeType}
																</Badge>
															</div>
															<p className="text-xs text-muted-foreground">
																{cert.expiresAt
																	? `Expires ${new Date(cert.expiresAt).toLocaleDateString()}`
																	: "Pending issuance"}
																{cert.lastError ? ` — ${cert.lastError}` : ""}
															</p>
														</div>
														<Button
															size="sm"
															variant="ghost"
															disabled={renewCertMutation.isPending}
															onClick={async () => {
																try {
																	await renewCertMutation.mutateAsync({
																		domain: cert.domain,
																	});
																	toast.success(
																		`Certificate renewed for ${cert.domain}`,
																	);
																	await refetchCerts();
																} catch (error) {
																	toast.error(
																		error instanceof Error
																			? error.message
																			: `Renewal failed for ${cert.domain}`,
																	);
																}
															}}
														>
															Renew
														</Button>
													</li>
												))}
											</ul>
										)}
									</div>
								)}

								{nodeStatsAgent?.swarmActive && (
									<div className="rounded-lg border p-4 flex items-center justify-between gap-4 flex-wrap">
										<div className="space-y-1">
											<div className="flex items-center gap-2 text-sm font-medium">
												<span>Cluster Autoscaler Metrics Agent</span>
												<Badge
													variant={
														nodeStatsAgent.installed ? "default" : "secondary"
													}
												>
													{nodeStatsAgent.installed
														? `${nodeStatsAgent.runningTasks}/${nodeStatsAgent.totalNodes} nodes`
														: "Not Deployed"}
												</Badge>
											</div>
											<p className="text-xs text-muted-foreground">
												Read-only global Swarm proxy (~6 MB RAM/node) required
												for collecting worker-node container CPU &amp; memory
												for service autoscaling.
											</p>
										</div>
										<div className="flex items-center gap-2">
											{nodeStatsAgent.installed ? (
												<Button
													size="sm"
													variant="outline"
													isLoading={removeAgentMutation.isPending}
													onClick={async () => {
														try {
															await removeAgentMutation.mutateAsync();
															toast.success("Cluster metrics agent removed.");
															await refetchAgent();
														} catch (error) {
															toast.error(
																error instanceof Error
																	? error.message
																	: "Failed to remove metrics agent",
															);
														}
													}}
												>
													Remove Agent
												</Button>
											) : (
												<Button
													size="sm"
													variant="secondary"
													isLoading={setupAgentMutation.isPending}
													onClick={async () => {
														try {
															await setupAgentMutation.mutateAsync();
															toast.success(
																"Cluster metrics agent deployed across Swarm nodes.",
															);
															await refetchAgent();
														} catch (error) {
															toast.error(
																error instanceof Error
																	? error.message
																	: "Failed to deploy metrics agent",
															);
														}
													}}
												>
													Deploy Metrics Agent
												</Button>
											)}
										</div>
									</div>
								)}
							</>
						)}
					</CardContent>
				</div>
			</Card>
		</div>
	);
};
