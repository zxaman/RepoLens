import cytoscape from 'cytoscape';
import fcose from 'cytoscape-fcose';
import { cytoscapeComponentPacker } from './cytoscape-component-packer';

// fCoSE expects a component-packing utility when packComponents is enabled. The lightweight
// RepoLens adapter packs actual Cytoscape connected components without adding presentation nodes.
cytoscape.use(cytoscapeComponentPacker);
cytoscape.use(fcose);
