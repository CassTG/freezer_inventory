// Fill these in from Supabase: Project Settings → API (or "Connect").
// The URL and the anon / publishable key are meant to be public — the
// database's access rules are what keep the data private.
// NEVER put the "service_role" / secret key here.
// Leave both blank to run the app in demo mode (data stays in your browser).
window.TRACKER_CONFIG = {
  supabaseUrl: "https://dilxmacxcozgeiqabuet.supabase.co",
  supabaseAnonKey: "sb_publishable_bXFG5BEAi90LB6ud1PS5Xw_mQv8fhXa",
  labName: "McKendry Lab",
  // Suggestions offered in the "Sample type" box (people can still type anything)
  sampleTypes: [
    "Muscle biopsy (snap-frozen)", "Muscle homogenate / lysate", "Myofibrillar fraction",
    "Sarcoplasmic fraction", "Plasma", "Serum", "Whole blood", "Urine",
    "Cell pellet", "Cell lysate", "Conditioned media", "RNA", "cDNA",
    "Antibody / reagent aliquot", "Other"
  ]
};
