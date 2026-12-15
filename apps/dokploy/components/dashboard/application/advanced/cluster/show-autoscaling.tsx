import { Activity, Loader2 } from "lucide-react";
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
import { Switch } from "@/components/ui/switch";
import { api } from "@/utils/api";

interface Props {
	applicationId: string;
}

export const ShowAutoscaling = ({ applicationId }: Props) => {
	const utils = api.useUtils();
	const { data, isLoading, refetch } =
		api.application.getAutoscaleStatus.useQuery(
			{ applicationId },
			{ enabled: !!applicationId, refetchInterval: 10_000 },
		);

	const updateMutation = api.application.updateAutoscaleConfig.useMutation();
	const setupAgentMutation = api.settings.setupNodeStatsAgent.useMutation();

	const [enabled, setEnabled] = useState(false);
	const [minReplicas, setMinReplicas] = useState("1");
	const [maxReplicas, setMaxReplicas] = useState("5");
	const [targetCpu, setTargetCpu] = useState("70");
	const [targetMem, setTargetMem] = useState("80");
	const [scaleUpCooldown, setScaleUpCooldown] = useState("60");
	const [scaleDownCooldown, setScaleDownCooldown] = useState("300");

	const hydratedSignatureRef = useRef<string | null>(null);
	const serverSignature = data?.config ? JSON.stringify(data.config) : null;

	useEffect(() => {
		if (!data?.config || !serverSignature) return;
		if (hydratedSignatureRef.current === serverSignature) return;
		hydratedSignatureRef.current = serverSignature;
		setEnabled(data.config.enabled);
		setMinReplicas(String(data.config.minReplicas));
		setMaxReplicas(String(data.config.maxReplicas));
		setTargetCpu(
			data.config.targetCpuPercent !== null
				? String(data.config.targetCpuPercent)
				: "",
		);
		setTargetMem(
			data.config.targetMemoryPercent !== null
				? String(data.config.targetMemoryPercent)
				: "",
		);
		setScaleUpCooldown(String(data.config.scaleUpCooldownSeconds));
		setScaleDownCooldown(String(data.config.scaleDownCooldownSeconds));
	}, [data?.config, serverSignature]);

	const onSave = async () => {
		const parsedMin = Number.parseInt(minReplicas, 10) || 1;
		const parsedMax = Number.parseInt(maxReplicas, 10) || parsedMin;
		const parsedCpu = targetCpu.trim() ? Number.parseInt(targetCpu, 10) : null;
		const parsedMem = targetMem.trim() ? Number.parseInt(targetMem, 10) : null;
		const parsedUp = Number.parseInt(scaleUpCooldown, 10) || 60;
		const parsedDown = Number.parseInt(scaleDownCooldown, 10) || 300;

		try {
			await updateMutation.mutateAsync({
				applicationId,
				autoscaleConfig: {
					enabled,
					minReplicas: parsedMin,
					maxReplicas: parsedMax,
					targetCpuPercent: parsedCpu,
					targetMemoryPercent: parsedMem,
					scaleUpCooldownSeconds: parsedUp,
					scaleDownCooldownSeconds: parsedDown,
				},
			});
			toast.success(
				enabled ? "Autoscaling saved and active." : "Autoscaling disabled.",
			);
			await Promise.all([
				refetch(),
				utils.application.one.invalidate({ applicationId }),
			]);
		} catch (error) {
			toast.error(
				error instanceof Error
					? error.message
					: "Failed to save autoscaling configuration",
			);
		}
	};

	const needsClusterAgent = Boolean(
		data && data.agent.totalNodes > 1 && !data.agent.installed,
	);

	return (
		<Card className="bg-background">
			<CardHeader className="flex flex-row items-start justify-between gap-4">
				<div>
					<CardTitle className="text-xl flex items-center gap-2">
						<Activity className="size-5 text-muted-foreground" />
						Autoscaling (CPU &amp; Memory)
						{data &&
							(data.config.enabled ? (
								<Badge>Enabled</Badge>
							) : (
								<Badge variant="secondary">Disabled</Badge>
							))}
					</CardTitle>
					<CardDescription>
						Automatically scale Swarm replicas between min and max bounds based
						on live container CPU and memory utilization.
					</CardDescription>
				</div>
				<Switch
					checked={enabled}
					disabled={!data || data.isRemoteServer || updateMutation.isPending}
					onCheckedChange={setEnabled}
				/>
			</CardHeader>

			<CardContent className="flex flex-col gap-4">
				{isLoading ? (
					<div className="flex items-center gap-2 text-sm text-muted-foreground">
						<Loader2 className="size-4 animate-spin" />
						Loading autoscaling settings...
					</div>
				) : data?.isRemoteServer ? (
					<AlertBlock type="info">
						Swarm autoscaling is available for applications running on the local
						Swarm cluster.
					</AlertBlock>
				) : (
					<>
						{needsClusterAgent && (
							<AlertBlock type="warning">
								<div className="flex items-center justify-between gap-3 flex-wrap">
									<span>
										Multi-node Swarm detected ({data?.agent.totalNodes} nodes).
										Deploy the lightweight Cluster Metrics Agent so Dokploy can
										read container CPU/memory from worker nodes.
									</span>
									<Button
										size="sm"
										variant="secondary"
										isLoading={setupAgentMutation.isPending}
										onClick={async () => {
											try {
												await setupAgentMutation.mutateAsync();
												toast.success("Cluster metrics agent deployed.");
												await refetch();
											} catch (error) {
												toast.error(
													error instanceof Error
														? error.message
														: "Failed to deploy metrics agent",
												);
											}
										}}
									>
										Deploy Cluster Metrics Agent
									</Button>
								</div>
							</AlertBlock>
						)}

						<div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
							<div className="space-y-1.5">
								<Label htmlFor="autoscale-min">Min Replicas</Label>
								<Input
									id="autoscale-min"
									type="number"
									min={1}
									max={50}
									value={minReplicas}
									onChange={(e) => setMinReplicas(e.target.value)}
								/>
							</div>

							<div className="space-y-1.5">
								<Label htmlFor="autoscale-max">Max Replicas</Label>
								<Input
									id="autoscale-max"
									type="number"
									min={1}
									max={100}
									value={maxReplicas}
									onChange={(e) => setMaxReplicas(e.target.value)}
								/>
							</div>

							<div className="space-y-1.5">
								<Label htmlFor="autoscale-cpu">
									Target CPU %{" "}
									<span className="text-xs text-muted-foreground font-normal">
										({data?.hasCpuLimit ? "of CPU limit" : "of 1 vCPU"})
									</span>
								</Label>
								<Input
									id="autoscale-cpu"
									type="number"
									min={10}
									max={95}
									placeholder="Disabled"
									value={targetCpu}
									onChange={(e) => setTargetCpu(e.target.value)}
								/>
							</div>

							<div className="space-y-1.5">
								<Label htmlFor="autoscale-mem">
									Target Memory %{" "}
									<span className="text-xs text-muted-foreground font-normal">
										({data?.hasMemoryLimit ? "of mem limit" : "of node RAM"})
									</span>
								</Label>
								<Input
									id="autoscale-mem"
									type="number"
									min={10}
									max={95}
									placeholder="Disabled"
									value={targetMem}
									onChange={(e) => setTargetMem(e.target.value)}
								/>
							</div>

							<div className="space-y-1.5">
								<Label htmlFor="autoscale-up-cd">Scale-Up Cooldown (s)</Label>
								<Input
									id="autoscale-up-cd"
									type="number"
									min={15}
									max={3600}
									value={scaleUpCooldown}
									onChange={(e) => setScaleUpCooldown(e.target.value)}
								/>
							</div>

							<div className="space-y-1.5">
								<Label htmlFor="autoscale-down-cd">
									Scale-Down Stabilization (s)
								</Label>
								<Input
									id="autoscale-down-cd"
									type="number"
									min={30}
									max={7200}
									value={scaleDownCooldown}
									onChange={(e) => setScaleDownCooldown(e.target.value)}
								/>
							</div>
						</div>

						{data?.config.enabled && data.live && (
							<div className="rounded-lg border p-3 space-y-2 text-sm">
								<div className="flex items-center justify-between flex-wrap gap-2">
									<span className="font-medium">
										Live Status — {data.live.currentReplicas} replica(s)
									</span>
									<div className="flex items-center gap-2">
										<Badge variant="outline">
											CPU:{" "}
											{data.live.avgCpuPercent !== null
												? `${data.live.avgCpuPercent.toFixed(1)}%`
												: "—"}
										</Badge>
										<Badge variant="outline">
											Mem:{" "}
											{data.live.avgMemoryPercent !== null
												? `${data.live.avgMemoryPercent.toFixed(1)}%`
												: "—"}
										</Badge>
										<Badge variant="secondary">
											{data.live.metricsSource === "cluster-agent"
												? "Cluster Agent"
												: "Local Socket"}
										</Badge>
									</div>
								</div>
								<p className="text-xs text-muted-foreground">
									{data.live.lastError
										? `Error: ${data.live.lastError}`
										: data.live.lastDecision}
									{data.live.lastScaleAt
										? ` · Last scaled ${new Date(data.live.lastScaleAt).toLocaleTimeString()}`
										: ""}
								</p>
							</div>
						)}

						<div className="flex justify-end">
							<Button onClick={onSave} isLoading={updateMutation.isPending}>
								Save Autoscaling
							</Button>
						</div>
					</>
				)}
			</CardContent>
		</Card>
	);
};
