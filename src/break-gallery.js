// Public-domain works from The Met Open Access collection. Filenames are
// museum object IDs so the image, attribution and collection link stay paired.
/** @typedef {[number, string, string, string, string, string?]} Work */
/** @type {Work[]} */
const paintings = [
  [436535, 'Wheat Field with Cypresses', 'Vincent van Gogh', '1889', 'Follow the curves of the clouds down into the field of wheat.'],
  [436528, 'Irises', 'Vincent van Gogh', '1890', 'Look for the stems that bend away from the bouquet.'],
  [436965, 'The Monet Family in Their Garden at Argenteuil', 'Edouard Manet', '1874', 'Let your eyes wander from the figures into the patches of sunlight in the grass.'],
  [437654, 'Circus Sideshow', 'Georges Seurat', '1887–88', 'Look at the tiny points of color, then step back to see the glow of the lights.'],
  [437853, 'Venice, from the Porch of Madonna della Salute', 'J. M. W. Turner', 'ca. 1835', 'Notice where the buildings dissolve into their reflections.'],
  [438822, 'The Repast of the Lion', 'Henri Rousseau', 'ca. 1907', 'Try finding the lion among the layers of leaves.'],
  [45434, 'The Great Wave', 'Katsushika Hokusai', 'ca. 1830–32', 'Look through the curl of the wave for the tiny peak of Mount Fuji.', 'Woodblock print'],
  [436524, 'Sunflowers', 'Vincent van Gogh', '1887', 'Trace the loose edges of the petals against the blue.'],
];
/** @type {Work[]} */
const photographs = [
  [283107, 'The Ramparts of Carcassonne', 'Gustave Le Gray', '1851', 'Follow the changing shapes of the walls against the sky.'],
  [283122, 'Chêne dans les rochers à Fontainebleau', 'Gustave Le Gray', '1849–52', 'Trace a single branch outward from the trunk.'],
  [283124, 'Mediterranean Sea – Sète', 'Gustave Le Gray', '1857', 'Follow the horizon from one edge of the photograph to the other.'],
  [285467, 'La Reine Hortense', 'Gustave Le Gray', '1856', 'Find the thinnest lines of rigging against the sky.'],
  [283219, 'The Grizzly Giant, Mariposa Grove, Yosemite', 'Carleton E. Watkins', '1861', 'Look near the base of the tree for a sense of its scale.'],
  [663398, 'The Yosemite Valley from the Mariposa Trail', 'Carleton E. Watkins', '1865–66', 'Notice how the distant ridges grow lighter as they recede.'],
  [663400, 'El Capitan, Yosemite Valley', 'Carleton E. Watkins', '1865–66', 'Compare the vertical lines of the trees with the face of the cliff.'],
  [689997, 'View from the Sentinel Dome, Yosemite', 'Carleton E. Watkins', '1865–66', 'Let your gaze move slowly from the foreground to the farthest ridge.'],
];

export function pickGalleryPiece(recent, category) {
  const last = recent.at(-1);
  const cat = category || (last?.cat === 'Painting' ? 'Photograph' :
    last?.cat === 'Photograph' ? 'Painting' : Math.random() < 0.5 ? 'Painting' : 'Photograph');
  const pool = cat === 'Painting' ? paintings : photographs;
  const history = recent.map(piece => piece.title);
  const oldest = Math.min(...pool.map(([,title]) => history.lastIndexOf(title)));
  const choices = pool.filter(([,title]) => history.lastIndexOf(title) === oldest);
  const [id,title,artist,year,caption,medium] = choices[Math.floor(Math.random()*choices.length)];
  return { cat, title, artist, year, caption, medium:medium || cat, source:'The Met',
    url:'https://www.metmuseum.org/art/collection/search/'+id, imageUrl:'/gallery/'+id+'.jpg', gallery:true };
}

export function galleryNarration(title) {
  const work = [...paintings,...photographs].find(row => row[1] === title);
  return work ? work[1] + ' by ' + work[2] + '. ' + work[4] : null;
}
