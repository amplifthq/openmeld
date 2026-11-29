import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { spaceMessageDetailsQueryOptions } from "#/query/spaces/message-details";
import { delegatedWorkSummary } from "./space-message-delegations-presentation";

export function SpaceMessageDelegationSummary(input: {
	spaceId: string;
	signalId: string;
	openMeldProfileId?: string;
}) {
	const root = useRef<HTMLDivElement>(null);
	const [visible, setVisible] = useState(false);
	useEffect(() => {
		if (!root.current) {
			return;
		}
		const observer = new IntersectionObserver(
			(entries) => {
				setVisible(entries.some((entry) => entry.isIntersecting));
			},
			{ rootMargin: "100px" }
		);
		observer.observe(root.current);
		return () => observer.disconnect();
	}, []);
	const query = useQuery(
		spaceMessageDetailsQueryOptions({ ...input, enabled: visible })
	);
	const delegations = query.data?.delegations;
	if (!delegations?.groups.length) {
		return <div ref={root} />;
	}
	return (
		<div ref={root}>
			<p className="mt-2 text-muted-foreground text-sm">
				Delegated work · {delegatedWorkSummary(delegations)}
			</p>
		</div>
	);
}
