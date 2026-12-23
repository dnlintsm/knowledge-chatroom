import {
  useComponent,
  useDefaultRenderTool,
} from "@copilotkit/react-core/v2";

import {
  PieChart,
  PieChartProps,
} from "@/components/generative-ui/charts/pie-chart";
import {
  BarChart,
  BarChartProps,
} from "@/components/generative-ui/charts/bar-chart";
import { ToolReasoning } from "@/components/tool-rendering";
import { renderPaperTool } from "@/components/workspace/paper-cards";

/** What the chat draws besides text: charts Claude can show, and every tool call as a step. */
export const useChatRenderers = () => {
  useComponent({
    name: "pieChart",
    description: "Show data in the chat as a pie chart.",
    parameters: PieChartProps,
    render: PieChart,
  });

  useComponent({
    name: "barChart",
    description: "Show data in the chat as a bar chart.",
    parameters: BarChartProps,
    render: BarChart,
  });

  // Default Tool Rendering (backend tool UI)
  useDefaultRenderTool({
    render: ({ name, status, parameters, result }) => {
      // Paper search results show as cards.
      return renderPaperTool({ name, status, parameters, result }) ?? <ToolReasoning name={name} status={status} args={parameters} result={result} />;
    },
  });
};
